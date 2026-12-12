#!/usr/bin/env node

/**
 * One-shot JSON snapshot of the Equaxis harness runtime, consumed by Desktop
 * and CLI diagnostics. Strictly read-only and side-effect free: reads config,
 * #observability telemetry events, and #memory status without model calls.
 *
 * Usage: node scripts/harness-snapshot.mjs
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFileMemoryPort } from "#memory";
import { openProjectTelemetryReadOnly, resolveOtlpConfig } from "#observability";
import { loadEquaxisConfig } from "../src/equaxis-config.mjs";
import { runDoctor } from "../src/runtime-doctor.mjs";

// Runtime root vs project root (workspace holding config + .pi/runtime state).
// Equaxis Desktop spawns this script with the project root as cwd and EQUAXIS_PROJECT_ROOT set;
// running it manually from a checkout makes both the same directory.
const projectRoot = path.resolve(process.env.EQUAXIS_PROJECT_ROOT ?? process.cwd());

let config = null;
try {
  config = loadEquaxisConfig(projectRoot);
} catch (error) {
  config = { error: error instanceof Error ? error.message : String(error) };
}

/** 只读探测四层文件记忆端口（目录未初始化时零磁盘副作用）。 */
function probeMemoryPort() {
  try {
    const port = createFileMemoryPort({
      cwd: projectRoot,
      storage: config?.memory?.storage,
      rootDir: config?.memory?.rootDir
    });
    const status = port.status();
    const health = port.inspectHealth();
    return { ok: true, ...status, warnings: health.warnings };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

let doctor = null;
try {
  doctor = runDoctor({ projectRoot, cwd: projectRoot, env: process.env });
} catch (error) {
  doctor = { ok: false, checks: [], error: error instanceof Error ? error.message : String(error) };
}

const dashboard = {
  ok: doctor?.ok ?? false,
  checks: doctor?.checks ?? [],
  profile: config?.runtime?.profile ?? "full",
  mode: config?.reliability?.mode ?? "enforce"
};

const obsCfg = config && !config.error ? config.observability ?? {} : {};
let telemetrySnap = null;
try {
  telemetrySnap = openProjectTelemetryReadOnly({
    cwd: projectRoot,
    storage: obsCfg.storage,
    rootDir: obsCfg.rootDir,
    env: process.env,
    limit: 2000
  });
} catch {
  telemetrySnap = null;
}

const metrics = telemetrySnap?.metrics ?? null;
const evalStats = {
  samples: metrics?.toolCalls ?? 0,
  successRate: (metrics?.toolCalls ?? 0) > 0 ? metrics.toolSuccessRate : null,
  avgLatencyMs: (metrics?.toolCalls ?? 0) > 0 ? metrics.avgToolLatencyMs : null
};

const events = telemetrySnap?.events ?? [];
const byEvent = {};
let lastReliability = null;
let failureEvents = 0;
const errorDetails = [];

for (const entry of events) {
  if (!entry || typeof entry !== "object") continue;
  const evName = String(entry.event ?? "unknown");
  byEvent[evName] = (byEvent[evName] ?? 0) + 1;
  if (entry.data?.reliabilityState) {
    lastReliability = entry.data.reliabilityState;
  }
  const isFailure =
    entry.level === "error" ||
    entry.status === "error" ||
    entry.status === "blocked" ||
    /failed|error|blocked/i.test(evName) ||
    entry.data?.isError === true;
  if (isFailure) {
    failureEvents += 1;
    if (errorDetails.length < 20) {
      errorDetails.push({
        timestamp: entry.timestamp ?? null,
        event: evName,
        detail: entry.data?.error ?? entry.data?.reason ?? entry.data?.toolName ?? null
      });
    }
  }
}

const recentEvents = events.slice(-50).reverse().map((entry) => ({
  timestamp: entry.timestamp ?? null,
  source: entry.source ?? null,
  event: entry.event ?? null,
  kind: entry.kind ?? null,
  status: entry.status ?? null,
  sessionId: entry.sessionId ?? null,
  toolName: entry.data?.toolName ?? null,
  risk: entry.data?.risk ?? null,
  durationMs: entry.durationMs ?? entry.data?.durationMs ?? null,
  error: entry.data?.error ?? null,
  detail: entry.data ?? null
}));

let otlpCfg = { active: false, tracesUrl: "" };
try {
  otlpCfg = resolveOtlpConfig(obsCfg.otlp, process.env);
} catch {
  otlpCfg = { active: false, tracesUrl: "" };
}

/**
 * Aggregate token/cost usage from the project's session files. Every assistant
 * message carries `usage` (input/output/totalTokens + cost breakdown); summing
 * per provider/model gives a live spend picture for diagnostics.
 */
function collectSessionCosts() {
  const defaultSessionsRoot = (() => {
    const primary = path.join(os.homedir(), ".equaxis", "agent", "sessions");
    if (fs.existsSync(primary)) return primary;
    const legacy = path.join(os.homedir(), ".pi", "agent", "sessions");
    return fs.existsSync(legacy) ? legacy : primary;
  })();
  const sessionsRoot =
    process.env.PI_CODING_AGENT_SESSION_DIR ??
    defaultSessionsRoot;
  const encoded = `--${projectRoot.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  const sessionDir = path.join(sessionsRoot, encoded);
  if (!fs.existsSync(sessionDir)) return null;
  const byModel = {};
  const bySession = [];
  let totalTokens = 0;
  let totalCostUsd = 0;
  const files = fs
    .readdirSync(sessionDir)
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => ({ name, stat: fs.statSync(path.join(sessionDir, name)) }))
    .sort((left, right) => left.stat.mtimeMs - right.stat.mtimeMs);
  for (const { name, stat } of files) {
    let sessionTokens = 0;
    let sessionCost = 0;
    for (const line of fs.readFileSync(path.join(sessionDir, name), "utf8").split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        const usage = entry.message?.usage;
        if (!usage || typeof usage !== "object") continue;
        const tokens = Number(usage.totalTokens) || 0;
        const cost = Number(usage.cost?.total) || 0;
        if (tokens <= 0 && cost <= 0) continue;
        const key = `${entry.message?.provider ?? "unknown"}/${entry.message?.model ?? "unknown"}`;
        const bucket =
          byModel[key] ??
          (byModel[key] = {
            provider: key.split("/")[0],
            model: key.split("/")[1],
            tokens: 0,
            costUsd: 0,
            sessions: 0
          });
        bucket.tokens += tokens;
        bucket.costUsd += cost;
        sessionTokens += tokens;
        sessionCost += cost;
      } catch {
        // catch-ok: 容错跳过 session JSONL 中的半写入或格式损坏行
      }
    }
    if (sessionTokens > 0 || sessionCost > 0) {
      bySession.push({
        session: name.slice(0, 30),
        modifiedAt: stat.mtime.toISOString(),
        tokens: sessionTokens,
        costUsd: sessionCost
      });
    }
    totalTokens += sessionTokens;
    totalCostUsd += sessionCost;
  }
  return {
    totalTokens,
    totalCostUsd,
    byModel: Object.values(byModel).sort((a, b) => b.costUsd - a.costUsd),
    bySession: bySession.slice(-15).reverse()
  };
}

/**
 * The harness persists its live state (mode/phase/counters/lastRisk) into the
 * most recent session file as `equaxis-reliability-state` entries.
 */
function findLatestReliabilityState() {
  const defaultSessionsRoot = (() => {
    const primary = path.join(os.homedir(), ".equaxis", "agent", "sessions");
    if (fs.existsSync(primary)) return primary;
    const legacy = path.join(os.homedir(), ".pi", "agent", "sessions");
    return fs.existsSync(legacy) ? legacy : primary;
  })();
  const sessionsRoot =
    process.env.PI_CODING_AGENT_SESSION_DIR ??
    defaultSessionsRoot;
  if (!fs.existsSync(sessionsRoot)) return null;
  let newest = null;
  for (const dirName of fs.readdirSync(sessionsRoot)) {
    const dir = path.join(sessionsRoot, dirName);
    let stat;
    try {
      stat = fs.statSync(dir);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;
    let newestFile = null;
    for (const fileName of fs.readdirSync(dir)) {
      if (!fileName.endsWith(".jsonl")) continue;
      const full = path.join(dir, fileName);
      const fileStat = fs.statSync(full);
      if (!newestFile || fileStat.mtimeMs > newestFile.mtimeMs) newestFile = { full, fileStat };
    }
    if (!newestFile) continue;
    let cwdMatches = false;
    try {
      const header = fs.readFileSync(newestFile.full, "utf8").split("\n", 1)[0];
      cwdMatches = JSON.parse(header).cwd === projectRoot;
    } catch {
      // catch-ok: 跳过无法读取或 JSON 损坏的会话头，继续检查其它会话目录
    }
    if (!cwdMatches) continue;
    if (!newest || newestFile.fileStat.mtimeMs > newest.fileStat.mtimeMs) newest = newestFile;
  }
  if (!newest) return null;
  let state = null;
  for (const line of fs.readFileSync(newest.full, "utf8").split("\n")) {
    try {
      const entry = JSON.parse(line);
      if (entry.type === "custom" && entry.customType === "equaxis-reliability-state") state = entry.data;
    } catch {
      // catch-ok: 容错跳过可靠性状态回溯中格式异常的 JSONL 行
    }
  }
  return { sessionFile: newest.full, state };
}

process.stdout.write(
  JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      projectRoot,
      config,
      dashboard,
      doctor,
      eval: evalStats,
      costs: collectSessionCosts(),
      memory: probeMemoryPort(),
      observability: {
        storage: String(obsCfg.storage ?? "project-global"),
        filePath: telemetrySnap?.filePath ?? null,
        exists: Boolean(telemetrySnap?.exists),
        otlpActive: Boolean(otlpCfg.active),
        ...(otlpCfg.tracesUrl ? { otlpEndpoint: otlpCfg.tracesUrl } : {}),
        metrics
      },
      reliability: findLatestReliabilityState(),
      traces: {
        total: metrics?.totalEvents ?? events.length,
        filePath: telemetrySnap?.filePath ?? null,
        byEvent,
        failureEvents,
        errorDetails,
        lastReliability,
        recentEvents
      }
    },
    null,
    2
  )
);
