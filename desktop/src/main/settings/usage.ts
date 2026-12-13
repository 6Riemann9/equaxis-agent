import path from "node:path";
import { listSessionMeta } from "../extras/ui-state-session-meta.js";
import type {
  UsageDailyPoint,
  UsageModeBreakdown,
  UsageModelBreakdown,
  UsageSummaryData
} from "../../shared/protocol.js";
import type { EquaxisServices } from "../equaxis-services.js";
import { importRepoModule } from "../paths.js";
import { resolveReadableSessionsDir } from "./shared.js";
import {
  addCounters, counters, label, localDay, modeOf, readSessions, reviewSamples,
  type Counters, type SessionSample, type UsageSample
} from "./usage-sessions.js";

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

function difference(current: Counters, previous: Counters): Counters {
  return {
    inputTokens: Math.max(0, current.inputTokens - previous.inputTokens),
    outputTokens: Math.max(0, current.outputTokens - previous.outputTokens),
    cacheReadTokens: Math.max(0, current.cacheReadTokens - previous.cacheReadTokens),
    cacheWriteTokens: Math.max(0, current.cacheWriteTokens - previous.cacheWriteTokens),
    totalTokens: Math.max(0, current.totalTokens - previous.totalTokens),
    costUsd: Math.max(0, current.costUsd - previous.costUsd)
  };
}

function sum(samples: UsageSample[]): Counters {
  const result = emptyUsageBreakdown();
  for (const sample of samples) addCounters(result, sample);
  return result;
}

function previousLogTotal(logs: Map<string, Counters> | undefined, day: string): Counters {
  const result = emptyUsageBreakdown();
  if (logs) {
    for (const [date, total] of logs) {
      if (date < day) addCounters(result, total);
    }
  }
  return result;
}

interface SessionDay {
  id: string;
  local: UsageSample[];
  events: UsageSample[];
  reviews: UsageSample[];
}

// Match by the unique request ID, including when a pending verdict is cancelled.
// Older traces precede their Pi entry by a few milliseconds, sometimes across midnight.
function reviewKey(id: string, row: SessionSample): string {
  if (row.reviewId) return JSON.stringify(["call", row.reviewId]);
  return JSON.stringify([id, row.reviewPhase, row.reviewMode, row.reviewRole, row.provider, row.model, row.inputTokens,
    row.outputTokens, row.cacheReadTokens, row.cacheWriteTokens, row.totalTokens]);
}

function takeReview(candidates: SessionSample[] | undefined, row: SessionSample): SessionSample | undefined {
  if (!candidates?.length) return;
  if (row.reviewId) return candidates.pop();
  let nearest = -1;
  let distance = 5_000;
  for (let i = 0; i < candidates.length; i++) {
    const delta = Math.abs((candidates[i].reviewTime ?? 0) - (row.reviewTime ?? 0));
    if (delta <= distance) {
      nearest = i;
      distance = delta;
    }
  }
  if (nearest >= 0) return candidates.splice(nearest, 1)[0];
}

// A turn_end event describes a session counter, whereas a log records actual models per message.
// Match on local day too, so one telemetry event cannot mask the rest of a multi-day session.
function reconcile({ local, events }: SessionDay, hasRewindBackup: boolean): UsageSample[] {
  if (!local.length) return events;
  if (!events.length) return local;

  const logged = sum(local);
  const reported = sum(events);
  if (!hasRewindBackup && !local.some(row => row.model) &&
    (reported.totalTokens !== logged.totalTokens || events.some(row => row.model))) {
    return events;
  }
  const mode = events.find(row => row.mode)?.mode;
  const rows = local.map(row => ({ ...row, mode: row.mode ?? mode }));
  // Never invent a per-model price for an aggregate cost. Preserve it at mode level below.
  if (!hasRewindBackup && reported.totalTokens > logged.totalTokens) {
    rows.push({
      day: events[0].day, mode, provider: null, model: null,
      ...difference(reported, logged)
    });
  } else if (rows.length === 1 && reported.totalTokens === logged.totalTokens && !logged.costUsd) {
    rows[0].costUsd = reported.costUsd;
  }
  return rows;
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
    scope?: "project" | "all";
    uiStateFile?: string;
  } = {}
): Promise<UsageSummaryData> {
  const days: 7 | 30 | 90 = daysInput === 7 || daysInput === 90 ? daysInput : 30;
  const resolvedCwd = path.resolve(cwd);
  const repoRoot = options.repoRoot ?? services.getRepoRoot();
  const now = options.now ?? new Date();

  const dailyMap = new Map<string, UsageDailyPoint>();
  for (let i = days - 1; i >= 0; i -= 1) {
    const d = new Date(now);
    d.setDate(d.getDate() - i);
    const date = localDay(d.getTime())!;
    dailyMap.set(date, { date, chat: 0, cowork: 0, code: 0, total: 0 });
  }
  const byMode = {
    chat: emptyUsageBreakdown(),
    cowork: emptyUsageBreakdown(),
    code: emptyUsageBreakdown()
  };
  const byModel = new Map<string, UsageModelBreakdown>();
  const groups = new Map<string, SessionDay>();
  function getGroup(id: string, day: string): SessionDay {
    const key = JSON.stringify([id, day]);
    let group = groups.get(key);
    if (!group) {
      group = { id, local: [], events: [], reviews: [] };
      groups.set(key, group);
    }
    return group;
  }

  const meta = listSessionMeta(options.uiStateFile ?? (options.piAgentHomeDir
    ? path.join(options.piAgentHomeDir, ".equaxis", "desktop-ui-state.json") : undefined));
  const scan = await readSessions(
    options.piSessionsDir ?? resolveReadableSessionsDir(options.piAgentHomeDir),
    options.scope === "project" ? resolvedCwd : undefined
  );
  let partial = scan.partial;
  let sessionLogsUsed = false;
  const loggedTotals = new Map<string, Map<string, Counters>>();
  const inheritedTotals = new Map<string, Counters>();
  const rewound = new Set<string>();
  const localReviews = new Map<string, SessionSample[]>();
  for (const session of scan.sessions) {
    // turn_end snapshots only describe assistant messages. Review calls are separate
    // requests and must not reduce main-session deltas at day or fork boundaries.
    const inherited = session.inherited.filter(row => !row.reviewRole);
    if (inherited.length) inheritedTotals.set(session.id, sum(inherited));
    if (session.rewound) rewound.add(session.id);
    const daysInFile = new Map<string, UsageSample[]>();
    for (const sample of session.samples) {
      if (sample.reviewRole) {
        // Work on a copy so matching a trace never mutates the cached on-disk sample.
        const row = { ...sample };
        const key = reviewKey(session.id, row);
        const matches = localReviews.get(key) ?? [];
        // A restored copy can have a new session ID and no parent link.
        if (row.reviewId && matches.length) {
          if (!matches[0].costUsd) matches[0].costUsd = row.costUsd;
          continue;
        }
        matches.push(row);
        localReviews.set(key, matches);
        if (dailyMap.has(sample.day)) {
          sessionLogsUsed = true;
          getGroup(session.id, sample.day).reviews.push(row);
        }
        continue;
      }
      const rows = daysInFile.get(sample.day) ?? [];
      rows.push(sample);
      daysInFile.set(sample.day, rows);
    }
    const history = loggedTotals.get(session.id) ?? new Map<string, Counters>();
    loggedTotals.set(session.id, history);
    for (const [day, samples] of daysInFile) {
      const total = sum(samples);
      history.set(day, total);
      if (!dailyMap.has(day)) continue;
      sessionLogsUsed = true;
      getGroup(session.id, day).local = samples;
    }
  }
  let telemetryUsed = false;
  try {
    const [config, obsMod] = await Promise.all([
      services.loadConfigSafe(resolvedCwd),
      importRepoModule<{
        openProjectTelemetryReadOnly: (opts: {
          cwd?: string;
          storage?: string;
          rootDir?: string;
          homeDir?: string;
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
      homeDir: options.piAgentHomeDir,
      env: process.env,
      // The rotating store already reads every retained archive here. Do not slice off
      // early counters or tool events after it has loaded them.
      limit: 0,
      includeArchives: true
    });
    const cumulative = new Map<string, { day: string; history: Counters[] }>();
    const reviewTraces = new Map<string, SessionSample>();
    for (const ev of telemetry.events) {
      if (!ev || typeof ev !== "object") continue;
      const day = localDay(ev.timestamp);
      if (!day) continue;
      const id = label(ev.sessionId) ?? "";
      const data = ev.data ?? {};
      const mode = meta[id]?.mode ?? modeOf(data.mode ?? data.topMode ?? ev.mode);
      if (ev.event === "repair_review_requested") {
        // This trace mirrors the custom session entry, not an additional model request.
        const time = new Date(ev.timestamp).getTime();
        for (const row of reviewSamples(data.phase, data.reviews, day, time, mode)) {
          if (!id && !row.reviewId) continue;
          const key = reviewKey(id, row);
          const trace = row.reviewId ? key : JSON.stringify([key, time, ev.traceId, ev.spanId]);
          const existing = reviewTraces.get(trace) ?? takeReview(localReviews.get(key), row);
          reviewTraces.set(trace, existing ?? row);
          if (existing) {
            if (!existing.costUsd && row.costUsd) {
              existing.costUsd = row.costUsd;
              if (dailyMap.has(existing.day)) telemetryUsed = true;
            }
            continue;
          }
          if (!dailyMap.has(day)) continue;
          getGroup(id, day).reviews.push(row);
          telemetryUsed = true;
        }
        continue;
      }
      if (dailyMap.has(day) &&
        (ev.event === "tool_result" || ev.event === "tool_execution_end") &&
        /^(web_crawl|web_fetch|web_search|search)$/i.test(String(data.toolName ?? ev.target ?? ""))) {
        byMode[mode ?? "code"].webSearches += 1;
        telemetryUsed = true;
      }
      const usage = counters(data.sessionUsage ?? data.usage, data.costUsd);
      if (!usage) continue;
      let delta = usage;
      if (id && data.incremental !== true && (ev.event === "turn_end" || data.sessionUsage || typeof data.costUsd === "number")) {
        const prev = cumulative.get(id);
        const history = prev?.history ?? [];
        let baseline = history.at(-1);
        const inherited = inheritedTotals.get(id);
        // A session may resume after telemetry rotation or a day with logging disabled.
        // Earlier messages count toward the first snapshot but not toward this day's usage.
        if (baseline && usage.totalTokens < baseline.totalTokens) {
          // A rewind keeps an earlier prefix. The active log + .rewind backup supply
          // the exact billed calls. With telemetry alone, estimate from an earlier
          // counter on this branch instead of counting the entire prefix a second time.
          while (history.length && history.at(-1)!.totalTokens > usage.totalTokens) history.pop();
          const exact = rewound.has(id) && loggedTotals.get(id)?.has(day);
          if (!exact && dailyMap.has(day)) partial = true;
          baseline = history.at(-1) ?? inherited ?? usage;
        } else if (prev?.day !== day) {
          const logged = previousLogTotal(loggedTotals.get(id), day);
          if (inherited) addCounters(logged, inherited);
          if (logged.totalTokens > (baseline?.totalTokens ?? 0) && logged.totalTokens <= usage.totalTokens) {
            baseline = logged;
          }
        }
        if (baseline && usage.totalTokens >= baseline.totalTokens) delta = difference(usage, baseline);
        history.push(usage);
        cumulative.set(id, { day, history });
      }
      if (!dailyMap.has(day) || (!delta.totalTokens && !delta.costUsd)) continue;
      telemetryUsed = true;
      getGroup(id, day).events.push({
        day, mode, model: label(data.model?.id ?? data.model), provider: label(data.provider ?? data.model?.provider),
        ...delta
      });
    }
  } catch {
    partial = true;
  }

  for (const group of groups.values()) {
    const rows = reconcile(group, rewound.has(group.id));
    const eventMode = group.events.find(row => row.mode)?.mode;
    for (const row of [...rows, ...group.reviews]) {
      const { day, mode: fallback, provider, model } = row;
      const mode = meta[group.id]?.mode ?? fallback ?? eventMode ?? "code";
      addCounters(byMode[mode], row);
      const point = dailyMap.get(day)!;
      point[mode] += row.totalTokens;
      point.total += row.totalTokens;
      const key = JSON.stringify([provider, model]);
      const prev = byModel.get(key);
      if (prev) addCounters(prev, row);
      else {
        const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens, costUsd } = row;
        byModel.set(key, { provider, model, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens, costUsd });
      }
    }
    // The harness rounds to 4 decimals. Prefer unrounded per-message costs when available.
    if (group.events.length && group.local.length && !rows.some(row => row.costUsd > 0)) {
      const mode = meta[group.id]?.mode ?? group.events[0].mode ?? rows[0].mode ?? "code";
      byMode[mode].costUsd += sum(group.events).costUsd;
    }
  }
  const totalTokens = byMode.chat.totalTokens + byMode.cowork.totalTokens + byMode.code.totalTokens;
  const sourceLabel = telemetryUsed && sessionLogsUsed
    ? "Equaxis Telemetry + Local Sessions"
    : telemetryUsed
      ? "Equaxis Local Telemetry"
      : sessionLogsUsed
        ? "Local Sessions"
        : "No recorded usage yet";
  return {
    days,
    partial,
    byMode,
    byModel: [...byModel.values()].sort((a, b) =>
      b.totalTokens - a.totalTokens || (a.model ?? "").localeCompare(b.model ?? "") ||
      (a.provider ?? "").localeCompare(b.provider ?? "")),
    daily: [...dailyMap.values()],
    totalTokens,
    sourceLabel
  };
}
