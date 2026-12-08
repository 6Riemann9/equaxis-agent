import fs from "node:fs";
import path from "node:path";
import type {
  UsageDailyPoint,
  UsageModeBreakdown,
  UsageSummaryData
} from "../../shared/protocol.js";
import type { EquaxisServices } from "../equaxis-services.js";
import { importRepoModule } from "../paths.js";
import { resolvePiAgentDir } from "./shared.js";

function emptyUsageBreakdown(): UsageModeBreakdown {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    webSearches: 0,
    costUsd: 0
  };
}

function formatDateDayUtc(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function extractDayKey(tsValue: unknown): string | null {
  if (typeof tsValue === "number" && Number.isFinite(tsValue) && tsValue > 0) {
    return formatDateDayUtc(new Date(tsValue));
  }
  if (typeof tsValue === "string" && tsValue.trim()) {
    const ms = Date.parse(tsValue.trim());
    if (Number.isFinite(ms)) {
      return formatDateDayUtc(new Date(ms));
    }
  }
  return null;
}

function addIntoBreakdown(
  target: UsageModeBreakdown,
  src: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    totalTokens?: number;
    costUsd?: number;
    webSearches?: number;
  }
): number {
  const inp = Math.max(0, Number(src.inputTokens ?? 0) || 0);
  const out = Math.max(0, Number(src.outputTokens ?? 0) || 0);
  const cr = Math.max(0, Number(src.cacheReadTokens ?? 0) || 0);
  const cw = Math.max(0, Number(src.cacheWriteTokens ?? 0) || 0);
  const explicitTotal = Number(src.totalTokens ?? 0) || 0;
  const computedTotal = explicitTotal > 0 ? explicitTotal : inp + out + cr + cw;

  target.inputTokens += inp;
  target.outputTokens += out;
  target.cacheReadTokens += cr;
  target.cacheWriteTokens += cw;
  target.totalTokens += computedTotal;
  target.webSearches += Math.max(0, Number(src.webSearches ?? 0) || 0);
  target.costUsd += Math.max(0, Number(src.costUsd ?? 0) || 0);
  return computedTotal;
}

function detectModeFromTelemetryEvent(ev: Record<string, any>): "chat" | "cowork" | "code" {
  const rawMode = String(ev?.data?.mode ?? ev?.data?.topMode ?? ev?.mode ?? "")
    .trim()
    .toLowerCase();
  if (rawMode === "chat") return "chat";
  if (rawMode === "cowork") return "cowork";
  return "code";
}

function extractTokenFields(usageObj: unknown): {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
} | null {
  if (!usageObj || typeof usageObj !== "object") return null;
  const u = usageObj as Record<string, unknown>;
  const inputTokens = Math.max(0, Number(u.inputTokens ?? u.input ?? 0) || 0);
  const outputTokens = Math.max(0, Number(u.outputTokens ?? u.output ?? 0) || 0);
  const cacheReadTokens = Math.max(0, Number(u.cacheReadTokens ?? u.cacheRead ?? 0) || 0);
  const cacheWriteTokens = Math.max(
    0,
    Number(u.cacheCreationTokens ?? u.cacheWriteTokens ?? u.cacheWrite ?? 0) || 0
  );
  const totalRaw = Number(u.totalTokens ?? 0) || 0;
  const totalTokens =
    totalRaw > 0 ? totalRaw : inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
  if (totalTokens <= 0) return null;
  return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens };
}

function collectJsonlFilesBounded(rootDir: string, maxFiles: number): string[] {
  if (!rootDir || !fs.existsSync(rootDir)) return [];
  const candidates: Array<{ file: string; mtimeMs: number }> = [];
  const stack: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];
  const maxScan = Math.max(maxFiles * 16, 2000);

  while (stack.length > 0 && candidates.length < maxScan) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (candidates.length >= maxScan) break;
      const full = path.join(current.dir, entry.name);
      if (entry.isDirectory()) {
        if (current.depth < 3) {
          stack.push({ dir: full, depth: current.depth + 1 });
        }
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        try {
          const stat = fs.statSync(full);
          candidates.push({ file: full, mtimeMs: stat.mtimeMs });
        } catch {
          // catch-ok: 忽略并发删除或无权限读取的单个 JSONL 文件
        }
      }
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates.slice(0, maxFiles).map((c) => c.file);
}

/** 聚合指定天数内的 Equaxis 本地遥测与 Pi 会话用量，自动去重避免重复统计。 */
export async function getUsageSummary(
  cwd: string,
  daysInput: unknown,
  services: EquaxisServices,
  options: {
    repoRoot?: string;
    piSessionsDir?: string;
    piAgentHomeDir?: string;
    now?: Date;
  } = {}
): Promise<UsageSummaryData> {
  const days: 7 | 30 | 90 = daysInput === 7 || daysInput === 90 ? daysInput : 30;
  const resolvedCwd = path.resolve(cwd);
  const repoRoot = options.repoRoot ?? services.getRepoRoot();
  const now = options.now ?? new Date();

  const dailyList: UsageDailyPoint[] = [];
  const dailyMap = new Map<string, UsageDailyPoint>();
  for (let i = days - 1; i >= 0; i -= 1) {
    const d = new Date(now.getTime() - i * 86_400_000);
    const key = formatDateDayUtc(d);
    const point: UsageDailyPoint = { date: key, chat: 0, cowork: 0, code: 0, total: 0 };
    dailyList.push(point);
    dailyMap.set(key, point);
  }

  const byMode = {
    chat: emptyUsageBreakdown(),
    cowork: emptyUsageBreakdown(),
    code: emptyUsageBreakdown()
  };

  const sessionsSeenInTelemetry = new Set<string>();
  let telemetryUsed = false;

  try {
    const [config, obsMod] = await Promise.all([
      services.loadConfigSafe(resolvedCwd),
      importRepoModule<{
        openProjectTelemetryReadOnly: (opts: {
          cwd?: string;
          storage?: string;
          rootDir?: string;
          env?: NodeJS.ProcessEnv;
          limit?: number;
          includeArchives?: boolean;
        }) => { exists: boolean; events: Array<Record<string, any>> };
      }>("packages/observability/index.mjs", repoRoot)
    ]);

    const obsCfg = config?.observability ?? {};
    const telemetry = obsMod.openProjectTelemetryReadOnly({
      cwd: resolvedCwd,
      storage: obsCfg.storage,
      rootDir: obsCfg.rootDir,
      env: process.env,
      limit: 10000,
      includeArchives: true
    });

    if (telemetry.exists && Array.isArray(telemetry.events) && telemetry.events.length > 0) {
      telemetryUsed = true;
      const cumulativeBySession = new Map<
        string,
        {
          mode: "chat" | "cowork" | "code";
          day: string;
          inputTokens: number;
          outputTokens: number;
          cacheReadTokens: number;
          cacheWriteTokens: number;
          totalTokens: number;
          costUsd: number;
        }
      >();

      for (const ev of telemetry.events) {
        if (!ev || typeof ev !== "object") continue;
        const day = extractDayKey(ev.timestamp);
        const mode = detectModeFromTelemetryEvent(ev);
        const data = ev.data && typeof ev.data === "object" ? ev.data : {};
        const inWindow = Boolean(day && dailyMap.has(day));

        if (
          inWindow &&
          (ev.event === "tool_result" || ev.event === "tool_execution_end") &&
          /^(web_crawl|web_fetch|web_search|search)$/i.test(String(data.toolName ?? ev.target ?? ""))
        ) {
          byMode[mode].webSearches += 1;
        }

        const usage = extractTokenFields(data.sessionUsage ?? data.usage);
        if (!usage) continue;

        const sessionId = typeof ev.sessionId === "string" && ev.sessionId.trim() ? ev.sessionId.trim() : "";
        const isCumulative =
          ev.event === "turn_end" ||
          Boolean(data.sessionUsage) ||
          (typeof data.costUsd === "number" && data.incremental !== true);

        if (isCumulative && sessionId) {
          if (inWindow) sessionsSeenInTelemetry.add(sessionId);
          const prev = cumulativeBySession.get(sessionId);
          const curCost = Math.max(0, Number(data.costUsd ?? 0) || 0);
          const isReset = Boolean(prev && usage.totalTokens < prev.totalTokens);
          const deltaInput = isReset ? usage.inputTokens : Math.max(0, usage.inputTokens - (prev?.inputTokens ?? 0));
          const deltaOutput = isReset ? usage.outputTokens : Math.max(0, usage.outputTokens - (prev?.outputTokens ?? 0));
          const deltaCacheRead = isReset ? usage.cacheReadTokens : Math.max(0, usage.cacheReadTokens - (prev?.cacheReadTokens ?? 0));
          const deltaCacheWrite = isReset ? usage.cacheWriteTokens : Math.max(0, usage.cacheWriteTokens - (prev?.cacheWriteTokens ?? 0));
          const deltaTotal = isReset ? usage.totalTokens : Math.max(0, usage.totalTokens - (prev?.totalTokens ?? 0));
          const deltaCost = isReset ? curCost : Math.max(0, curCost - (prev?.costUsd ?? 0));

          if (inWindow && day && (deltaTotal > 0 || deltaCost > 0)) {
            const added = addIntoBreakdown(byMode[mode], {
              inputTokens: deltaInput,
              outputTokens: deltaOutput,
              cacheReadTokens: deltaCacheRead,
              cacheWriteTokens: deltaCacheWrite,
              totalTokens: deltaTotal,
              costUsd: deltaCost
            });
            const bucket = dailyMap.get(day);
            if (bucket && added > 0) {
              bucket[mode] += added;
              bucket.total += added;
            }
          }

          cumulativeBySession.set(sessionId, {
            mode,
            day: day ?? prev?.day ?? "",
            inputTokens: isReset ? usage.inputTokens : Math.max(prev?.inputTokens ?? 0, usage.inputTokens),
            outputTokens: isReset ? usage.outputTokens : Math.max(prev?.outputTokens ?? 0, usage.outputTokens),
            cacheReadTokens: isReset ? usage.cacheReadTokens : Math.max(prev?.cacheReadTokens ?? 0, usage.cacheReadTokens),
            cacheWriteTokens: isReset ? usage.cacheWriteTokens : Math.max(prev?.cacheWriteTokens ?? 0, usage.cacheWriteTokens),
            totalTokens: isReset ? usage.totalTokens : Math.max(prev?.totalTokens ?? 0, usage.totalTokens),
            costUsd: isReset ? curCost : Math.max(prev?.costUsd ?? 0, curCost)
          });
        } else if (inWindow && day) {
          const added = addIntoBreakdown(byMode[mode], {
            ...usage,
            costUsd: Number(data.costUsd ?? 0) || 0
          });
          const bucket = dailyMap.get(day);
          if (bucket && added > 0) {
            bucket[mode] += added;
            bucket.total += added;
          }
        }
      }
    }
  } catch {
    // catch-ok: 遥测模块不可用或读取失败时退回会话日志扫描
  }

  // 补充扫描 Pi 本地会话 JSONL（忽略已在遥测中聚合的 sessionId，避免双倍计算）
  const piSessionsDir =
    options.piSessionsDir ?? path.join(resolvePiAgentDir(options.piAgentHomeDir), "sessions");
  const sessionFiles = collectJsonlFilesBounded(piSessionsDir, 120);
  let sessionLogsUsed = false;

  for (const file of sessionFiles) {
    try {
      const stat = fs.statSync(file);
      if (stat.size > 6 * 1024 * 1024) continue;
      const content = fs.readFileSync(file, "utf8");
      const lines = content.split(/\r?\n/);
      let fileSessionId = path.basename(file, ".jsonl");

      for (const line of lines) {
        if (!line.trim()) continue;
        let rec: Record<string, any>;
        try {
          rec = JSON.parse(line) as Record<string, any>;
        } catch {
          continue;
        }
        if (rec.type === "session" && typeof rec.id === "string" && rec.id.trim()) {
          fileSessionId = rec.id.trim();
          continue;
        }
        if (sessionsSeenInTelemetry.has(fileSessionId)) {
          continue;
        }

        const msg = rec.type === "message" && rec.message ? rec.message : rec;
        if (!msg || msg.role !== "assistant") continue;
        const fields = extractTokenFields(msg.usage);
        if (!fields) continue;
        const day = extractDayKey(rec.timestamp ?? msg.timestamp ?? stat.mtimeMs);
        if (!day || !dailyMap.has(day)) continue;

        sessionLogsUsed = true;
        const costTotal = Number(msg.usage?.cost?.total ?? 0) || 0;
        const added = addIntoBreakdown(byMode.code, { ...fields, costUsd: costTotal });
        const bucket = dailyMap.get(day);
        if (bucket && added > 0) {
          bucket.code += added;
          bucket.total += added;
        }
      }
    } catch {
      // catch-ok: 损坏或无权限读取的单个会话文件安全跳过
    }
  }

  const totalTokens =
    byMode.chat.totalTokens + byMode.cowork.totalTokens + byMode.code.totalTokens;

  const sourceLabel = telemetryUsed && sessionLogsUsed
    ? "Equaxis Telemetry + Local Pi Sessions"
    : telemetryUsed
      ? "Equaxis Local Telemetry"
      : sessionLogsUsed
        ? "Local Pi Sessions"
        : "No recorded usage yet";

  return {
    days,
    byMode,
    daily: dailyList,
    totalTokens,
    sourceLabel
  };
}
