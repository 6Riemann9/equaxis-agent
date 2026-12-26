import { Type } from "typebox";
import {
  buildWorkingStateCapsule,
  changeHygieneState,
  cleanupStaleToolOutputs,
  compactionDirectives,
  computeBranchTurnOffset,
  extractTextFromContent,
  foldDiscarded,
  hasPendingPostCompactRecite,
  protectedCalls,
  pruneOldCompactionOutputs,
  resolveSafeCompactionThinkingLevel,
  restoreHygieneState,
  stateType
} from "../../src/context-hygiene-state.mjs";
import {
  DEFAULT_IMAGE_KEEP_RECENT_TURNS,
  DEFAULT_IMAGE_TOTAL_BASE64_BYTES,
  DEFAULT_SAFE_PAYLOAD_BYTES,
  HYGIENE_MARKER,
  buildSpilledPreview,
  estimateMessagesPayloadBytes,
  extractShellErrorHighlights,
  projectMultimodalContext,
  resolveSpillRelPath,
  sanitizeToolCallId,
  spillSessionPrefix,
  stripAnsiAndProgress
} from "../../src/context-hygiene-media.mjs";
import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createExtensionRuntimeServices } from "../../src/extension-runtime-services.mjs";
import {
  appendProjectedCustomMessage,
  beforeAgentStartUserText,
  buildBeforeAgentStartMessageResult,
  createBoundedAbortSignal,
  extractAgentEndLifecycle,
  extractTurnEndAnchors,
  normalizeCompactionFileOps
} from "../../src/pi-kernel-adapter.mjs";
import { isDoubleBlindRequest, projectRepairContext, testResult } from "../../src/repair-context.mjs";
import { BLIND_REVIEW, blindBrief, freezeTools } from "../../src/double-blind.mjs";
import { reviewRepair, skipHistory } from "../../src/repair-review.mjs";
import { resolveProjectRuntimeDir } from "#protocol/equaxis-paths";

export {
  projectMultimodalContext,
  pruneOldCompactionOutputs,
  resolveSpillRelPath,
  sanitizeToolCallId,
  spillSessionPrefix,
  stripAnsiAndProgress
};

export const SPILL_BYTE_LIMIT = 32 * 1024;
export const SPILL_LINE_LIMIT = 300;
export const HEAD_LINES = 60;
export const TAIL_LINES = 40;
export const COMPACT_KEEP_RECENT_TURNS = 6;
export const DEFAULT_REVIEW_TIMEOUT_MS = 45_000;

const INSPECTION_TOOLS = new Set(["settings_panel", "web_crawl", "web_search"]);
const INSPECTION_BYTE_MULTIPLIER = 2;
const INSPECTION_LINE_MULTIPLIER = 3;
// 上游 Pi 内置的 bash/powershell/read 始终携带 structuredContent，不能因此跳过溢写保护
const TEXT_PRIMARY_TOOLS = new Set(["bash", "powershell", "read", "grep", "grep_batch", "find", "ls"]);
const SAFE_COMPACT_COOLDOWN_MS = 60_000;
const COMPACT_DIRECTIVE_CUSTOM_TYPE = "equaxis-compaction-directives";

export interface ContextHygieneOptions {
  reviewTimeoutMs?: number;
  reviewRepairFn?: typeof reviewRepair;
  imageKeepRecentTurns?: number;
  maxImageBase64Bytes?: number;
  maxProjectedPayloadBytes?: number;
  safeCompactCooldownMs?: number;
}

export default function contextHygieneExtension(pi: ExtensionAPI, options: ContextHygieneOptions = {}): void {
  const services = createExtensionRuntimeServices({
    cwd: process.cwd(),
    extensionId: "context-hygiene",
    pi
  });
  const reviewTimeoutMs = Math.max(20, Number(options.reviewTimeoutMs ?? DEFAULT_REVIEW_TIMEOUT_MS));
  const runReviewRepair = options.reviewRepairFn ?? reviewRepair;
  const imageKeepRecentTurns = options.imageKeepRecentTurns ?? DEFAULT_IMAGE_KEEP_RECENT_TURNS;
  const maxImageBase64Bytes = options.maxImageBase64Bytes ?? DEFAULT_IMAGE_TOTAL_BASE64_BYTES;
  const maxProjectedPayloadBytes = options.maxProjectedPayloadBytes ?? DEFAULT_SAFE_PAYLOAD_BYTES;
  const safeCompactCooldownMs = Math.max(0, Number(options.safeCompactCooldownMs ?? SAFE_COMPACT_COOLDOWN_MS));

  let context: ExtensionContext | undefined;

  function resolveCwd(ctx?: Pick<ExtensionContext, "cwd">): string {
    const next = ctx?.cwd ?? context?.cwd;
    if (next && path.resolve(next) !== services.cwd) {
      services.configure(next);
    }
    return next ?? services.cwd;
  }

  function resolveHygieneLimits(cwd: string, toolName?: string) {
    if (cwd && path.resolve(cwd) !== services.cwd) {
      services.configure(cwd);
    }
    const ch = (services.config as { compaction?: { contextHygiene?: Record<string, unknown> } })?.compaction?.contextHygiene;
    const baseByteLimit =
      typeof ch?.spillByteLimit === "number" && Number.isInteger(ch.spillByteLimit)
        ? ch.spillByteLimit
        : SPILL_BYTE_LIMIT;
    const baseLineLimit =
      typeof ch?.spillLineLimit === "number" && Number.isInteger(ch.spillLineLimit)
        ? ch.spillLineLimit
        : SPILL_LINE_LIMIT;
    const headLines =
      typeof ch?.headLines === "number" && Number.isInteger(ch.headLines) ? ch.headLines : HEAD_LINES;
    const tailLines =
      typeof ch?.tailLines === "number" && Number.isInteger(ch.tailLines) ? ch.tailLines : TAIL_LINES;
    const isInspectionTool = typeof toolName === "string" && INSPECTION_TOOLS.has(toolName);
    return {
      effectiveByteLimit: isInspectionTool ? baseByteLimit * INSPECTION_BYTE_MULTIPLIER : baseByteLimit,
      effectiveLineLimit: isInspectionTool ? baseLineLimit * INSPECTION_LINE_MULTIPLIER : baseLineLimit,
      headLines,
      tailLines
    };
  }

  let frozen: ReturnType<typeof freezeTools> | undefined;
  pi.on("tool_result", async (event, ctx) => {
    frozen?.result(event);
    const toolName = typeof event.toolName === "string" ? event.toolName : "";
    if (event.structuredContent !== undefined && !TEXT_PRIMARY_TOOLS.has(toolName)) return;
    if ((event.details as any)?.contextHygieneSpilled) return;

    const extracted = extractTextFromContent(event.content);
    if (!extracted) return;
    if (extracted.text.includes(`${HYGIENE_MARKER} 工具输出超限`)) return;

    const cwd = resolveCwd(ctx);
    const { effectiveByteLimit, effectiveLineLimit, headLines, tailLines } = resolveHygieneLimits(
      cwd,
      toolName
    );
    const totalBytes = Buffer.byteLength(extracted.text, "utf8");
    const lines = extracted.text.split(/\r?\n/);
    const overflow = totalBytes > effectiveByteLimit || lines.length > effectiveLineLimit;
    const details = (event.details ?? {}) as Record<string, any>;
    const source = /\.[cm]?[jt]sx?$/i;
    const binaryOfficeDoc = /\.(?:xlsx?|docx?|pptx?|pdf)$/i;
    const largeTabularDoc = /\.(?:csv|tsv|jsonl|ndjson)$/i;
    let hint = "";
    let hintKind: "codeGraph" | "document" | "" = "";
    if (!details.documentHintAttached && toolName === "read") {
      const file = String((event.input as { path?: string })?.path ?? "");
      const isBinaryOffice = binaryOfficeDoc.test(file);
      const isLargeTable = !event.isError && largeTabularDoc.test(file) && (overflow || details.truncation?.truncated);
      if (isBinaryOffice || isLargeTable) {
        const active = pi.getActiveTools?.() ?? [];
        hint = active.includes("document_inspect") || active.includes("document_query")
          ? "Use document_inspect / document_query for structured queries on Office/PDF or large tabular files."
          : 'Use tool_search("document") -> document_inspect / document_query for Office/PDF or large tabular files.';
        hintKind = "document";
      }
    }
    if (!hint && !event.isError && !details.codeGraphHintAttached && (overflow || details.truncation?.truncated)) {
      const file = String((event.input as { path?: string })?.path ?? "");
      if (toolName === "read" && source.test(file) && !(lines.length < 3 && /^\s*[{[]/.test(extracted.text))) {
        const active = pi.getActiveTools?.() ?? [];
        hint = active.includes("code_graph_query") && active.includes("ast_inspect")
          ? "Use code_graph_query and ast_inspect to locate references."
          : 'Locate references via tool_search("code_graph_query ast_inspect").';
        hintKind = "codeGraph";
      }
      if ((toolName === "grep" || toolName === "grep_batch") && overflow) {
        const files = new Set(lines.map(line => line.match(/^(.+?\.[cm]?[jt]sx?)(?=[:\-]\d+)/i)?.[1]).filter(Boolean));
        if (files.size >= 3) {
          hint = 'Try code_graph_query(kind="impact") or preview ast_rename(scope="workspace").';
          hintKind = "codeGraph";
        }
      }
    }
    if (!overflow) return hint ? {
      content: [...event.content, { type: "text" as const, text: hint }],
      details: {
        ...details,
        ...(hintKind === "codeGraph" ? { codeGraphHintAttached: true } : {}),
        ...(hintKind === "document" ? { documentHintAttached: true } : {})
      }
    } : undefined;

    const safeId = sanitizeToolCallId(event.toolCallId);
    const sessionId = ctx?.sessionManager?.getSessionId?.() ?? context?.sessionManager?.getSessionId?.() ?? "";
    const sessPrefix = spillSessionPrefix(sessionId);
    const fileName = sessPrefix ? `${sessPrefix}_${safeId}.log` : `${safeId}.log`;
    const outDir = resolveProjectRuntimeDir(cwd, { defaultSubdir: "tool-outputs" });
    const absPath = path.join(outDir, fileName);
    const relPath = resolveSpillRelPath(cwd, absPath, fileName);
    let spillWriteError = "";
    try {
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(absPath, extracted.text, "utf8");
    } catch (err) {
      spillWriteError = services.diagnostics.message(err);
    }

    // 在溢写裁断之前先基于完整未截断原文计算测试裁决，解除大测试输出导致 task-acceptance 一刀切判 inconclusive 的死锁
    let equaxisTestVerdict: Record<string, unknown> | undefined;
    if ((toolName === "bash" || toolName === "powershell") && typeof (event.input as any)?.command === "string") {
      const cmd = String((event.input as any).command).trim();
      const receipt = (event.details as any)?.equaxisExecution;
      const errFlag = Boolean(
        event.isError || receipt?.blockedBySandbox || (Number.isSafeInteger(receipt?.exitCode) && receipt.exitCode !== 0)
      );
      const parsedTest = testResult(cmd, extracted.text, errFlag, toolName);
      if (parsedTest) {
        const cleanLines = stripAnsiAndProgress(extracted.text).split(/\r?\n/);
        const origIdx = cleanLines.map((_, idx) => idx);
        const failureDigest = parsedTest.failed
          ? extractShellErrorHighlights(cleanLines, origIdx, 0, cleanLines.length).slice(0, 12).join("\n")
          : "";
        equaxisTestVerdict = {
          cmd,
          keys: parsedTest.keys,
          failed: parsedTest.failed,
          incomplete: parsedTest.incomplete,
          names: parsedTest.names.slice(0, 20),
          summary: parsedTest.summary,
          exitCode: Number.isSafeInteger(receipt?.exitCode) ? receipt.exitCode : errFlag ? 1 : 0,
          ...(failureDigest ? { failureDigest } : {}),
          ...(!spillWriteError ? { logPath: absPath } : {})
        };
      }
    }

    const { preview: rawPreview, previewBytes, indexEntries } = buildSpilledPreview(extracted.text, absPath, relPath, headLines, tailLines, toolName);
    const preview = spillWriteError
      ? rawPreview.replace(
          /完整原文已转储至:\n完整路径:[^\n]*\n相对路径:[^\n]*\n[^\n]*/,
          `完整原文转储失败（${spillWriteError}），已回退为受限头尾预览以保护上下文预算。`
        )
      : rawPreview;
    const traceCtx = ctx ?? context;
    if (traceCtx) {
      services.trace.record(traceCtx, spillWriteError ? "tool_output_spill_failed" : "tool_output_spilled", {
        ...(spillWriteError ? { level: "warn", error: spillWriteError } : { relPath }),
        toolName,
        toolCallId: event.toolCallId,
        bytes: totalBytes,
        previewBytes,
        lines: lines.length,
        indexEntries
      });
    }

    return {
      content: [{ type: "text" as const, text: hint ? preview + "\n" + hint : preview }, ...extracted.nonTextBlocks],
      details: {
        ...(event.details && typeof event.details === "object" ? event.details : {}),
        contextHygieneSpilled: true,
        ...(hint && hintKind === "codeGraph" ? { codeGraphHintAttached: true } : {}),
        ...(hint && hintKind === "document" ? { documentHintAttached: true } : {}),
        ...(equaxisTestVerdict ? { equaxisTestVerdict } : {}),
        ...(!spillWriteError ? { spilledOutputPath: absPath, spilledRelPath: relPath } : { spillWriteError }),
        originalBytes: totalBytes,
        originalLines: lines.length
      },
      isError: event.isError
    };
  });

  const limitsForPins = () => services.config?.compaction?.contextHygiene ?? {};
  let state = restoreHygieneState([]);
  let recite = false;
  let lastCapsuleContent = "";
  let pendingCapsuleContent: string | null = null;
  let pendingSafeCompact: { reason: string; projectedBytes: number; usagePercent: number | null } | null = null;
  let lastBudgetWarnSig = "";
  let compactInFlight = false;
  let lastAutoCompactAt = 0;
  let compactionThinkingRestore: { previousLevel: string; clampedLevel: string; detachAbort?: () => void } | null = null;

  function restoreCompactionThinkingLevel(applyRestore: boolean) {
    const pending = compactionThinkingRestore;
    if (!pending) return;
    compactionThinkingRestore = null;
    pending.detachAbort?.();
    if (!applyRestore) return;
    if (typeof pi.getThinkingLevel === "function" && typeof pi.setThinkingLevel === "function") {
      try {
        if (pi.getThinkingLevel() === pending.clampedLevel) {
          pi.setThinkingLevel(pending.previousLevel as Parameters<ExtensionAPI["setThinkingLevel"]>[0]);
        }
      } catch {
        // catch-ok: 会话已卸载或模型不可用时静默跳过思考等级恢复
      }
    }
  }

  function resetCompactionWatch() {
    pendingSafeCompact = null;
    lastBudgetWarnSig = "";
    compactInFlight = false;
    lastAutoCompactAt = 0;
    pendingCapsuleContent = null;
  }

  function restore(ctx: ExtensionContext) {
    resolveCwd(ctx);
    restoreCompactionThinkingLevel(false);
    const branch = ctx.sessionManager?.getBranch?.() ?? [];
    state = restoreHygieneState(branch, limitsForPins());
    recite = hasPendingPostCompactRecite(branch, state, COMPACT_DIRECTIVE_CUSTOM_TYPE);
    lastCapsuleContent = "";
    resetCompactionWatch();
  }

  function change(input: { action: string; [key: string]: unknown }, ctx?: Pick<ExtensionContext, "cwd">) {
    resolveCwd(ctx);
    if (input.action !== "list") {
      const next = changeHygieneState(state, input, limitsForPins());
      pi.appendEntry(stateType, next);
      state = next;
    }
    return state;
  }

  pi.registerTool({
    name: "context_pin", label: "Context pins", defaultActive: false,
    description: "Preserve concise facts across compaction, or mark exploratory branches disposable. turnRange is inclusive, starting at 1.",
    parameters: Type.Object({
      action: Type.Union(["add","remove","list","discard"].map(a => Type.Literal(a))),
      id: Type.Optional(Type.String({maxLength:100})), text: Type.Optional(Type.String({maxLength:8192})),
      priority: Type.Optional(Type.Union([Type.Literal("normal"),Type.Literal("critical")])),
      label: Type.Optional(Type.String()), conclusion: Type.Optional(Type.String()),
      keywords: Type.Optional(Type.Array(Type.String())), toolCallIds: Type.Optional(Type.Array(Type.String())),
      turnRange: Type.Optional(Type.Array(Type.Integer({minimum:1}),{minItems:2,maxItems:2}))
    }, { additionalProperties: false }),
    async execute(_id, input, _signal, _onUpdate, ctx) {
      const details = change(input, ctx);
      return { content: [{type:"text" as const, text:JSON.stringify(details)}], details };
    }
  });
  if (typeof pi.registerCommand === "function") pi.registerCommand("context-pin", {
    description: "Keep notes through compaction [critical <text> | list | remove <id> | <text>]",
    async handler(raw, ctx) {
      const arg = raw.trim();
      const result = change(!arg || arg === "list" ? {action:"list"} : arg.startsWith("remove ")
        ? {action:"remove",id:arg.slice(7).trim()}
        : {action:"add",text:arg.replace(/^critical +/,""),priority:arg.startsWith("critical ")?"critical":"normal"}, ctx);
      ctx.ui.notify(JSON.stringify(result),"info");
    }
  });
  if (typeof pi.registerCommand === "function") pi.registerCommand("context-discard", {
    description: "Fold an exploration during compaction <keyword> | <conclusion>",
    async handler(raw, ctx) {
      const [label,...rest] = raw.split("|");
      const result = change({action:"discard",label,conclusion:rest.join("|")}, ctx);
      ctx.ui.notify(JSON.stringify(result.discardedBranches),"info");
    }
  });

  let activeReview: ReturnType<typeof createBoundedAbortSignal> | undefined;
  let exploration: {historyCount?:number; recentQueries?:string[]; explorations?:number} | undefined;
  function cancelReview() {
    frozen = undefined;
    activeReview?.abort();
    activeReview = undefined;
    exploration = undefined;
  }

  function readCompactionSettings(ctx?: ExtensionContext) {
    resolveCwd(ctx);
    const comp = (services.config as {
      compaction?: { enabled?: boolean; strategy?: string; thresholdPercent?: number; midTurnEnabled?: boolean };
    })?.compaction;
    return {
      enabled: comp?.enabled !== false && comp?.strategy !== "off",
      thresholdPercent: Number.isFinite(Number(comp?.thresholdPercent)) ? Number(comp?.thresholdPercent) : 80,
      midTurnEnabled: comp?.midTurnEnabled !== false
    };
  }

  function readUsagePercent(ctx?: ExtensionContext): number | null {
    try {
      const usage = ctx?.getContextUsage?.() as { percent?: number | null; tokens?: number | null; contextWindow?: number | null } | undefined;
      if (typeof usage?.percent === "number" && Number.isFinite(usage.percent)) return usage.percent;
      if (typeof usage?.tokens === "number" && typeof usage?.contextWindow === "number" && usage.contextWindow > 0) {
        return (usage.tokens / usage.contextWindow) * 100;
      }
    } catch {
      // catch-ok: 上下文用量探测失败不阻断正常请求
    }
    return null;
  }

  function evaluateSafeCompact(
    ctx: ExtensionContext | undefined,
    source: "turn_end" | "agent_settled",
    anchors?: { hasToolResults?: boolean }
  ) {
    if (!ctx) return;
    const settings = readCompactionSettings(ctx);
    if (!settings.enabled) return;
    const usagePercent = readUsagePercent(ctx);
    const overBytes = Boolean(pendingSafeCompact && pendingSafeCompact.projectedBytes > maxProjectedPayloadBytes);
    const overPercent = usagePercent !== null && usagePercent >= settings.thresholdPercent;
    if (!overBytes && !overPercent) return;

    const reason = overBytes ? "payload_bytes" : "threshold_percent";
    const projectedBytes = pendingSafeCompact?.projectedBytes ?? 0;
    if (source === "turn_end") {
      if (!settings.midTurnEnabled) return;
      // Pi 的 ctx.compact() 会先 abort 在途运行；仅在已空闲或无后续工具轮次时在 turn_end 直接触发，否则留待 agent_settled 安全收口
      const isIdle = typeof ctx.isIdle === "function" ? ctx.isIdle() : !anchors?.hasToolResults;
      if (!isIdle) {
        if (!pendingSafeCompact) pendingSafeCompact = { reason, projectedBytes, usagePercent };
        return;
      }
    }
    if (compactInFlight || ctx.hasPendingMessages?.()) return;
    if (safeCompactCooldownMs > 0 && lastAutoCompactAt > 0 && Date.now() - lastAutoCompactAt < safeCompactCooldownMs) return;
    if (typeof ctx.compact !== "function") return;

    compactInFlight = true;
    lastAutoCompactAt = Date.now();
    pendingSafeCompact = null;
    services.trace.record(ctx, "context_safe_compact_triggered", {
      source,
      reason,
      projectedBytes,
      budgetBytes: maxProjectedPayloadBytes,
      usagePercent,
      thresholdPercent: settings.thresholdPercent
    });
    try {
      ctx.compact({
        customInstructions: "Context safety threshold reached; preserve active goal, modified files, and unresolved tasks.",
        onComplete: () => {
          compactInFlight = false;
        },
        onError: (err: unknown) => {
          compactInFlight = false;
          services.trace.record(ctx, "context_safe_compact_failed", {
            level: "warn",
            source,
            error: services.diagnostics.message(err)
          });
        }
      });
    } catch (err) {
      compactInFlight = false;
      services.trace.record(ctx, "context_safe_compact_failed", {
        level: "warn",
        source,
        error: services.diagnostics.message(err)
      });
    }
  }

  pi.on("input", () => { cancelReview(); });
  pi.on("session_tree", (_event, ctx) => { cancelReview(); restore(ctx); });
  pi.on("session_compact", () => {
    cancelReview();
    restoreCompactionThinkingLevel(true);
    if (pendingCapsuleContent !== null) {
      lastCapsuleContent = pendingCapsuleContent;
      pendingCapsuleContent = null;
    }
    compactInFlight = false;
    pendingSafeCompact = null;
    lastBudgetWarnSig = "";
    recite = true;
  });
  pi.on("session_compact_failed", () => {
    restoreCompactionThinkingLevel(true);
    pendingCapsuleContent = null;
    compactInFlight = false;
  });

  function buildPostCompactReciteText(): string {
    const dir = compactionDirectives(state, true);
    return [lastCapsuleContent, dir?.content ?? ""].filter(Boolean).join("\n\n");
  }

  pi.on("before_agent_start", (event) => {
    cancelReview();
    const prompt = beforeAgentStartUserText(event);
    // 普通任务不再按关键字正则盲目注入 repairBrief，把规划与验证节奏还给模型；仅显式双盲与压缩后复诵注入
    const blind = isDoubleBlindRequest(prompt);
    const reciteText = recite ? buildPostCompactReciteText() : "";
    recite = false;
    if (!reciteText && !blind) return;
    return buildBeforeAgentStartMessageResult(
      reciteText ? COMPACT_DIRECTIVE_CUSTOM_TYPE : "equaxis-repair-brief",
      [blind ? blindBrief : "", reciteText].filter(Boolean).join("\n\n")
    );
  });

  pi.on("context", (event, ctx) => {
    const view = projectRepairContext(event.messages, protectedCalls(state));
    const { historyCount, recentQueries, explorations } = view;
    exploration = { historyCount, recentQueries, explorations };
    let nextMessages = view.messages;
    if (view.messages !== event.messages) {
      services.trace.record(ctx, "repair_context_projected", {
        removedChars: view.removedChars,
        hints: view.hints
      });
    }

    // 发给模型前淘汰过旧/超预算的 toolResult 多模态图片块，绝不改写磁盘历史
    const mediaView = projectMultimodalContext(nextMessages, {
      keepRecentTurns: imageKeepRecentTurns,
      maxImageBase64Bytes
    });
    if (mediaView.messages !== nextMessages) {
      nextMessages = mediaView.messages;
      services.trace.record(ctx, "context_media_evicted", {
        evictedCount: mediaView.evictedCount,
        evictedBytes: mediaView.evictedBytes,
        keptImageCount: mediaView.keptImageCount,
        keptImageBytes: mediaView.keptImageBytes
      });
    }

    // mid-turn 自动压缩后在本轮剩余步骤持续通过 context 投影补注（不在此处清 recite，待下次 before_agent_start 持久化接棒后清零）
    if (recite) {
      const reciteText = buildPostCompactReciteText();
      if (reciteText) {
        const projected = appendProjectedCustomMessage(nextMessages, COMPACT_DIRECTIVE_CUSTOM_TYPE, reciteText);
        if (projected) nextMessages = projected;
      }
    }

    // 监控投影后总字节数与 equaxis.json 压缩阈值，超安全预算时记告警并预约安全压缩保护
    const projectedBytes = estimateMessagesPayloadBytes(nextMessages);
    const settings = readCompactionSettings(ctx);
    const usagePercent = readUsagePercent(ctx);
    if (projectedBytes > maxProjectedPayloadBytes) {
      const sig = `${Math.floor(projectedBytes / (256 * 1024))}:${mediaView.evictedCount}`;
      if (sig !== lastBudgetWarnSig) {
        lastBudgetWarnSig = sig;
        services.trace.record(ctx, "context_payload_budget_exceeded", {
          level: "warn",
          projectedBytes,
          budgetBytes: maxProjectedPayloadBytes,
          evictedImages: mediaView.evictedCount,
          keptImageBytes: mediaView.keptImageBytes,
          usagePercent,
          thresholdPercent: settings.thresholdPercent
        });
        if (ctx?.hasUI && typeof ctx?.ui?.notify === "function") {
          const mb = (projectedBytes / (1024 * 1024)).toFixed(2);
          ctx.ui.notify(
            `上下文投影体积达 ${mb} MiB（超安全预算），将在本步结束后${settings.enabled && typeof ctx.compact === "function" ? "自动触发保护性压缩" : "建议执行 /compact"}。`,
            "warning"
          );
        }
      }
      pendingSafeCompact = { reason: "payload_bytes", projectedBytes, usagePercent };
    } else if (usagePercent !== null && usagePercent >= settings.thresholdPercent && settings.enabled) {
      pendingSafeCompact = { reason: "threshold_percent", projectedBytes, usagePercent };
    } else {
      pendingSafeCompact = null;
    }

    if (nextMessages === event.messages) return;
    return { messages: nextMessages };
  });

  pi.on("turn_end", (event, ctx) => {
    const anchors = extractTurnEndAnchors(event);
    evaluateSafeCompact(ctx, "turn_end", anchors);
  });

  pi.on("agent_settled", (event, ctx) => {
    cancelReview();
    const lifecycle = extractAgentEndLifecycle(event);
    if (lifecycle.aborted) {
      pendingSafeCompact = null;
      return;
    }
    if (!lifecycle.willRetry) {
      evaluateSafeCompact(ctx, "agent_settled");
    }
  });

  pi.on("tool_call", (event, ctx) => {
    if (frozen && !frozen.allow(event)) {
      return { block: true, reason: "Double-blind candidate frozen. Verification incomplete. Stop tool calls and report the discrepancy." };
    }
    if (!("command" in event.input) || !skipHistory(exploration, event.toolName, event.input.command)) return;
    services.trace.record(ctx, "repair_exploration_pivot", { toolName: event.toolName });
    return { block: true, reason: "Repeated exploration paused. Use current sources and tests. State the two likeliest causes, then run one distinguishing check instead of mining history." };
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    if (event?.outcome && event.outcome !== "completed") {
      cancelReview();
      return;
    }
    if (ctx.signal?.aborted) {
      cancelReview();
      return;
    }
    if (activeReview || ctx.hasPendingMessages?.()) return;
    // Pi 触发 agent_before_settle 时已清空 activeRun 致 ctx.signal 恒为 undefined，经防腐适配层提供有界超时与联动中止
    const bounded = createBoundedAbortSignal(ctx.signal, reviewTimeoutMs);
    activeReview = bounded;
    let abortResolve: (() => void) | undefined;
    const abortRace = new Promise<undefined>((resolve) => {
      if (bounded.signal.aborted) {
        resolve(undefined);
        return;
      }
      abortResolve = () => resolve(undefined);
      bounded.signal.addEventListener("abort", abortResolve, { once: true });
    });
    try {
      const recordDiscarded = (reviews: unknown) => services.trace.record(ctx, "repair_review_requested", {
        phase: "equaxis-review-incomplete", reviews
      });
      const recordPassed = (reviews: unknown, critic?: { verdict?: string; finding?: string }) =>
        services.trace.record(ctx, "repair_review_passed", {
          phase: "equaxis-review-passed",
          verdict: critic?.verdict ?? "pass",
          reviews
        });
      const reviewPromise = Promise.resolve(
        runReviewRepair(event, ctx, bounded.signal, recordDiscarded, { onPassed: recordPassed })
      ).catch(() => undefined);
      const review = await Promise.race([reviewPromise, abortRace]);
      if (bounded.isTimedOut()) {
        services.trace.record(ctx, "repair_review_timeout", { level: "warn", timeoutMs: reviewTimeoutMs });
      }
      if (!review || bounded.signal.aborted || activeReview !== bounded || ctx.hasPendingMessages?.()) {
        if (review?.details?.reviews) recordDiscarded(review.details.reviews);
        return;
      }
      frozen = review.customType === BLIND_REVIEW ? freezeTools(review.details.check) : undefined;
      services.trace.record(ctx, "repair_review_requested", {
        phase: review.customType, reviews: review.details?.reviews
      });
      return { entries: [...(event.entries ?? []), { ...review, type: "custom_message" as const }], continue: !review.display };
    } finally {
      if (abortResolve) bounded.signal.removeEventListener("abort", abortResolve);
      bounded.cleanup();
      if (activeReview === bounded) activeReview = undefined;
    }
  });

  pi.on("session_before_compact", async (event, ctx) => {
    const cwd = resolveCwd(ctx);
    const limits = resolveHygieneLimits(cwd);
    const sessionId = ctx?.sessionManager?.getSessionId?.() ?? "";
    const turnOffset = computeBranchTurnOffset(
      event.branchEntries,
      event.preparation?.messagesToSummarize,
      event.preparation?.turnPrefixMessages
    );
    const discardedMessages = foldDiscarded(event.preparation, state, { turnOffset });
    const protectedIds = protectedCalls(state) as Set<string>;
    // 先在参数截断前提取 Working State Capsule 并回补 fileOps.edited，防止 >24 文件 multi_edit 漏记修改清单
    const capsule = buildWorkingStateCapsule({
      cwd,
      sessionId,
      preparation: event.preparation,
      traceDir: services.config?.reliability?.traceDir,
      protectPaths: services.config?.reliability?.protectPaths
    });
    const { prunedCount, prunedImages = 0, prunedToolCalls = 0 } = pruneOldCompactionOutputs(
      event.preparation,
      event.branchEntries,
      {
        protectedCalls: protectedIds,
        keepRecentTurns: COMPACT_KEEP_RECENT_TURNS,
        cwd,
        sessionId,
        spillByteLimit: limits.effectiveByteLimit,
        spillLineLimit: limits.effectiveLineLimit
      }
    );
    // 经防腐层统一提取并回补 Pi fileOps.edited（兼容旧版 modified 字段，确保下游 computeFileLists 永不漏 edited）
    const normalizedFileOps = normalizeCompactionFileOps(event.preparation?.fileOps);
    if (event.preparation?.fileOps?.edited instanceof Set) {
      for (const editedPath of normalizedFileOps.edited) {
        event.preparation.fileOps.edited.add(editedPath);
      }
    }
    pendingCapsuleContent = capsule?.content ?? "";
    const directive = compactionDirectives(state);
    const additions = [capsule, directive].filter((m): m is NonNullable<typeof m> => Boolean(m)).map((m) => ({ ...m, role: "custom" as const }));
    if (additions.length > 0) {
      const splitWithoutHistory =
        Boolean(event.preparation.isSplitTurn) &&
        event.preparation.messagesToSummarize.length === 0 &&
        Array.isArray(event.preparation.turnPrefixMessages) &&
        event.preparation.turnPrefixMessages.length > 0;
      if (splitWithoutHistory) {
        event.preparation.turnPrefixMessages = [...event.preparation.turnPrefixMessages, ...additions];
      } else {
        event.preparation.messagesToSummarize = [...event.preparation.messagesToSummarize, ...additions];
      }
    }

    // 避免压缩摘要继承 thinkingLevel: max/xhigh 卡死或触发 length 截断；压缩结束/失败/中止后精确恢复
    let thinkingLevelClampedFrom: string | undefined;
    let thinkingLevelClampedTo: string | undefined;
    if (!event.signal?.aborted && typeof pi.getThinkingLevel === "function" && typeof pi.setThinkingLevel === "function") {
      try {
        restoreCompactionThinkingLevel(true);
        const currentLevel = String(pi.getThinkingLevel() ?? "");
        const safeTarget = resolveSafeCompactionThinkingLevel(currentLevel, ctx?.model);
        if (safeTarget) {
          pi.setThinkingLevel(safeTarget as Parameters<ExtensionAPI["setThinkingLevel"]>[0]);
          const actualLevel = String(pi.getThinkingLevel() ?? "");
          if (actualLevel && actualLevel !== currentLevel) {
            thinkingLevelClampedFrom = currentLevel;
            thinkingLevelClampedTo = actualLevel;
            let detachAbort: (() => void) | undefined;
            if (event.signal && typeof event.signal.addEventListener === "function") {
              const onAbort = () => restoreCompactionThinkingLevel(true);
              event.signal.addEventListener("abort", onAbort, { once: true });
              detachAbort = () => event.signal?.removeEventListener?.("abort", onAbort);
            }
            compactionThinkingRestore = { previousLevel: currentLevel, clampedLevel: actualLevel, detachAbort };
          }
        }
      } catch {
        // catch-ok: 思考等级钳制失败不影响压缩主链路
      }
    }

    const traceCtx = ctx ?? context;
    if (traceCtx) {
      services.trace.record(traceCtx, "compact_hygiene_applied", {
        prunedToolOutputs: prunedCount,
        prunedImages,
        prunedToolCalls,
        discardedMessages,
        pinnedCount: state.pins.length,
        pinnedBytes: state.pinnedBytes,
        droppedPins: state.dropped,
        protectedToolCalls: protectedIds.size,
        capsuleIncluded: Boolean(capsule),
        fileOpsRead: normalizedFileOps.read.size,
        fileOpsWritten: normalizedFileOps.written.size,
        fileOpsEdited: normalizedFileOps.edited.size,
        ...(thinkingLevelClampedFrom ? { thinkingLevelClampedFrom, thinkingLevelClampedTo } : {})
      });
    }
    if (prunedCount > 0 && traceCtx) {
      services.trace.record(traceCtx, "compact_pruned_tool_outputs", { prunedCount, prunedImages, prunedToolCalls });
    }
  });

  pi.on("session_start", async (_event, ctx) => {
    cancelReview();
    context = ctx;
    services.configure(ctx.cwd);
    restore(ctx);
    cleanupStaleToolOutputs(resolveProjectRuntimeDir(ctx.cwd, { defaultSubdir: "tool-outputs" }));
    services.status.set(ctx, "equaxis-hygiene", "Hygiene active");
  });

  pi.on("session_shutdown", async () => {
    cancelReview();
    restoreCompactionThinkingLevel(true);
    recite = false;
    lastCapsuleContent = "";
    resetCompactionWatch();
    context = undefined;
  });
}
