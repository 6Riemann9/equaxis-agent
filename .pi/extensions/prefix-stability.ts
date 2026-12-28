import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createExtensionRuntimeServices } from "../../src/extension-runtime-services.mjs";
import { createPrefixTracker, hashPrompt, stablePrefixStats } from "../../src/prefix-stability.mjs";

function sameFsPath(a: string, b: string): boolean {
  if (!a || !b) return a === b;
  const pa = path.resolve(a);
  const pb = path.resolve(b);
  return process.platform === "win32" ? pa.toLowerCase() === pb.toLowerCase() : pa === pb;
}

function safeSliceHead(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = maxChars;
  if (end > 0 && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

function readState(filePath: string): { sample?: string } | null {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as { sample?: string };
  } catch {
    return null;
  }
}

function writeState(filePath: string, state: { sample: string; at: string }): void {
  const dir = path.dirname(filePath);
  const tmpPath = `${filePath}.tmp-${process.pid}-${crypto.randomUUID()}`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    // 使用 PID + UUID 隔离临时文件并在 Windows EPERM/EEXIST/EBUSY 场景执行安全回退替换
    fs.writeFileSync(tmpPath, JSON.stringify(state), "utf8");
    try {
      fs.renameSync(tmpPath, filePath);
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === "EPERM" || code === "EEXIST" || code === "EBUSY") {
        // 避免先 unlink 再 rename 失败导致状态文件丢失，直接覆盖写入后清理临时文件
        fs.copyFileSync(tmpPath, filePath);
      } else {
        throw err;
      }
    }
  } catch {
    // catch-ok: 仅用于可观测记录，写状态失败绝不阻塞推理主流程
  } finally {
    if (fs.existsSync(tmpPath)) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // catch-ok: 临时状态文件清理失败不影响主流程
      }
    }
  }
}

function buildToolManifestSummary(pi: ExtensionAPI): {
  header: string;
  toolCount: number;
  toolManifestSha: string | null;
} {
  if (typeof pi.getAllTools !== "function") {
    return { header: "", toolCount: 0, toolManifestSha: null };
  }
  try {
    const allTools = pi.getAllTools();
    const rawActive = typeof pi.getActiveTools === "function" ? pi.getActiveTools() : null;
    const activeNames = Array.isArray(rawActive) ? new Set(rawActive) : null;
    const selected = (
      activeNames !== null
        ? allTools.filter((tool) => activeNames.has(tool.name))
        : allTools
    )
      .slice()
      .sort((a, b) => a.name.localeCompare(b.name));

    if (selected.length === 0) {
      return { header: "", toolCount: 0, toolManifestSha: null };
    }

    const canonical = selected.map((tool) => ({
      name: tool.name,
      description: tool.description ?? "",
      parameters: tool.parameters ?? null
    }));
    const toolManifestSha = hashPrompt(JSON.stringify(canonical));
    return {
      header: `[tools:${selected.length}:${toolManifestSha}]\n`,
      toolCount: selected.length,
      toolManifestSha
    };
  } catch {
    return { header: "", toolCount: 0, toolManifestSha: null };
  }
}

/**
 * Prompt prefix-stability observability (KVFlow, NeurIPS 2025).
 *
 * Provider-side prefix caches (DeepSeek context caching, OpenAI automatic
 * prefix caching) reuse KV tensors of byte-stable prompt prefixes across
 * requests — cache hits are ~10x cheaper and skip prefill. KVFlow's core
 * insight applied to the harness layer: fixed content (system prompt,
 * tool schemas, static skill blocks) must stay a STABLE PREFIX, dynamic
 * content (per-task blocks, session history) must come AFTER it.
 */

interface PrefixStats {
  prevLength: number;
  currLength: number;
  commonPrefixLength: number;
  stableRatio: number | null;
  isBaseline?: boolean;
  window: number;
  minStableRatio: number | null;
  avgStableRatio: number | null;
}

export default function equaxisPrefixStability(pi: ExtensionAPI): void {
  const services = createExtensionRuntimeServices({ cwd: process.cwd(), extensionId: "prefix-stability", pi });
  let tracker = createPrefixTracker({ windowSize: 10 });
  const SAMPLE_CHARS = 120000;
  let loadedStateFile = "";
  let activeSessionId = "";
  let lastSessionSample = "";
  let currentSessionSample = "";
  let lastSystemPrompt = "";

  function ensureStateLoaded(
    ctx?: { cwd?: string; sessionManager?: { getSessionId?: () => string } },
    forceSessionSwitch = false
  ): string {
    if (ctx?.cwd && !sameFsPath(ctx.cwd, services.cwd)) {
      services.configure(ctx.cwd);
    }
    const stateFile = path.join(services.paths.telemetryRoot, "prefix-stability.json");
    const sessionId =
      typeof ctx?.sessionManager?.getSessionId === "function"
        ? String(ctx.sessionManager.getSessionId() ?? "")
        : "";
    if (!loadedStateFile || !sameFsPath(loadedStateFile, stateFile)) {
      loadedStateFile = stateFile;
      lastSessionSample = readState(stateFile)?.sample ?? "";
      currentSessionSample = "";
      lastSystemPrompt = "";
      tracker = createPrefixTracker({ windowSize: 10 });
      activeSessionId = sessionId;
      return stateFile;
    }
    const switched = forceSessionSwitch || Boolean(activeSessionId && sessionId && sessionId !== activeSessionId);
    if (switched) {
      if (currentSessionSample) {
        lastSessionSample = currentSessionSample;
      } else {
        lastSessionSample = readState(stateFile)?.sample ?? lastSessionSample;
      }
      currentSessionSample = "";
      lastSystemPrompt = "";
      tracker = createPrefixTracker({ windowSize: 10 });
      activeSessionId = sessionId;
    } else if (!activeSessionId && sessionId) {
      activeSessionId = sessionId;
    }
    return stateFile;
  }

  function trace(ctx: ExtensionContext, event: string, data: Record<string, unknown> = {}): void {
    services.trace.record(ctx, event, { kind: "prefix", ...data });
  }

  function updateStatus(ctx: ExtensionContext, stats: PrefixStats): void {
    // 第 0 轮冷启动基线尚无前序样本可比对，明确展示 baseline 状态而非 0%
    if (stats.isBaseline || stats.stableRatio === null) {
      services.status.set(ctx, "equaxis-prefix", `Prefix baseline (${stats.currLength} chars)`);
      return;
    }
    const pct = Math.round(stats.stableRatio * 100);
    services.status.set(ctx, "equaxis-prefix", `Prefix ${pct}% stable (${stats.commonPrefixLength}/${stats.currLength} chars)`);
  }

  pi.on("session_start", async (event, ctx) => {
    try {
      const isSessionSwitch = event?.reason === "new" || event?.reason === "resume" || event?.reason === "fork";
      ensureStateLoaded(ctx, isSessionSwitch);
    } catch {
      // catch-ok: observability only; never block session_start
    }
  });

  pi.on("before_agent_start", async (event, ctx) => {
    try {
      const stateFile = ensureStateLoaded(ctx);
      const currentSystemPrompt = String(event.systemPrompt ?? "");
      const { header: toolHeader, toolCount, toolManifestSha } = buildToolManifestSummary(pi);
      // 将活跃工具 Schema 摘要前缀与系统提示词组合纳入一致性统计，使工具抖动可被观测捕获
      const measuredPrompt = toolHeader ? `${toolHeader}${currentSystemPrompt}` : currentSystemPrompt;
      const sampleSlice = safeSliceHead(measuredPrompt, SAMPLE_CHARS);

      const crossSession = lastSessionSample
        ? stablePrefixStats(lastSessionSample, sampleSlice)
        : null;
      const systemPromptCrossTurn = lastSystemPrompt
        ? stablePrefixStats(lastSystemPrompt, currentSystemPrompt)
        : null;
      const stats = tracker.snapshot(measuredPrompt) as PrefixStats;
      const merged = {
        ...stats,
        crossSessionRatio: crossSession ? crossSession.stableRatio : null,
        crossSessionCommon: crossSession ? crossSession.commonPrefixLength : null,
        systemPromptStableRatio: systemPromptCrossTurn ? systemPromptCrossTurn.stableRatio : null,
        promptSha: hashPrompt(measuredPrompt),
        systemPromptSha: hashPrompt(currentSystemPrompt),
        toolCount,
        ...(toolManifestSha ? { toolManifestSha } : {})
      };
      trace(ctx, "prefix_stability", merged);
      updateStatus(ctx, merged);
      lastSystemPrompt = currentSystemPrompt;
      currentSessionSample = sampleSlice;
      writeState(stateFile, { sample: currentSessionSample, at: new Date().toISOString() });
    } catch {
      // catch-ok: Observability only; never block agent start on measurement failure.
    }
  });

  pi.on("session_shutdown", async () => {
    tracker = createPrefixTracker({ windowSize: 10 });
    loadedStateFile = "";
    activeSessionId = "";
    lastSessionSample = "";
    currentSessionSample = "";
    lastSystemPrompt = "";
    await services.dispose();
  });

  pi.registerCommand("equaxis-prefix", {
    description: "Show system-prompt prefix stability (KVFlow-style cache-friendliness)",
    handler: async (_args, ctx) => {
      ensureStateLoaded(ctx);
      const history = tracker.history();
      if (!history.length) {
        ctx.ui.notify("No system-prompt measurements yet this session.");
        return;
      }
      const lines = history.map((entry: { at: string; length: number; commonPrefixLength: number; stableRatio: number }, index: number) => {
        const pct = Math.round(entry.stableRatio * 100);
        return `${String(index + 1).padStart(2)}. ${entry.at.slice(11, 19)}  len=${String(entry.length).padStart(6)}  stable=${String(entry.commonPrefixLength).padStart(6)} (${String(pct).padStart(3)}%)`;
      });
      const avg = history.reduce((sum: number, entry: { stableRatio: number }) => sum + entry.stableRatio, 0) / history.length;
      const min = Math.min(...history.map((entry: { stableRatio: number }) => entry.stableRatio));
      const text = [
        `System prompt prefix stability (last ${history.length} requests):`,
        ...lines,
        "",
        `avg stable ratio: ${(avg * 100).toFixed(1)}%  min: ${(min * 100).toFixed(1)}%`,
        "",
        "KVFlow note: byte-stable prefixes hit provider prefix caches (cheaper + faster).",
        "If stability is low, dynamic blocks are being injected before fixed content.",
        "Fix: keep tool schemas / static instructions at the top, dynamic blocks after."
      ].join("\n");
      ctx.ui.notify(text);
    }
  });
}
