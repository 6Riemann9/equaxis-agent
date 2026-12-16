import path from "node:path";
import {
  MAX_EVENTS_SAFETY_CAP,
  REGRESSIONS_FILE_NAME,
  type EquaxisConfigPkgModule,
  type ObservabilityPkgModule,
  type ObservabilityServiceContext,
  type RawTelemetryEvent,
  detectSharedTelemetryDirectory,
  extractEventProjectCwd,
  globalConfigPathFromContext,
  normalizeCompareCwd,
  readRegressionsFileSafe
} from "./shared.js";

export type SessionOwnershipState =
  | { status: "unique"; cwd: string; cwdNorm: string }
  | { status: "conflict"; cwdNorms: Set<string> };

export type EventOwnershipResolution =
  | { status: "unique"; cwd: string; cwdNorm: string }
  | { status: "conflict" }
  | { status: "unknown" };

function recordOwnership(
  map: Map<string, SessionOwnershipState>,
  key: string,
  cwd: string
): void {
  const cwdNorm = normalizeCompareCwd(cwd);
  const prev = map.get(key);
  if (!prev) {
    map.set(key, { status: "unique", cwd, cwdNorm });
    return;
  }
  if (prev.status === "unique") {
    if (prev.cwdNorm !== cwdNorm) {
      map.set(key, { status: "conflict", cwdNorms: new Set([prev.cwdNorm, cwdNorm]) });
    }
    return;
  }
  prev.cwdNorms.add(cwdNorm);
}

/**
 * 扫描遥测事件构建 Session -> 项目归属映射；同一 sessionId 一旦出现多个不同项目 cwd 即不可逆标记为 conflict。
 */
export function buildSessionOwnershipMap(
  events: RawTelemetryEvent[]
): Map<string, SessionOwnershipState> {
  const map = new Map<string, SessionOwnershipState>();
  for (const ev of events) {
    if (!ev || typeof ev !== "object") continue;
    const sid = typeof ev.sessionId === "string" ? ev.sessionId.trim() : "";
    const cwd = extractEventProjectCwd(ev);
    if (sid && cwd) recordOwnership(map, sid, cwd);
  }
  return map;
}

/**
 * 为无 sessionId 的匿名事件构建 traceId -> 项目归属映射，同样对混入多项目的 traceId 不可逆标记为 conflict。
 */
export function buildAnonTraceOwnershipMap(
  events: RawTelemetryEvent[]
): Map<string, SessionOwnershipState> {
  const map = new Map<string, SessionOwnershipState>();
  for (const ev of events) {
    if (!ev || typeof ev !== "object") continue;
    const sid = typeof ev.sessionId === "string" ? ev.sessionId.trim() : "";
    if (sid) continue;
    const tid = typeof ev.traceId === "string" ? ev.traceId.trim() : "";
    const cwd = extractEventProjectCwd(ev);
    if (tid && cwd) recordOwnership(map, tid, cwd);
  }
  return map;
}

/**
 * 解析单条遥测事件的项目归属：所属 Session（或无 Session 的 Trace）一旦冲突即强制返回 conflict，禁止单项目认领。
 */
export function resolveEventOwnership(
  ev: RawTelemetryEvent,
  sessionMap: Map<string, SessionOwnershipState>,
  anonTraceMap?: Map<string, SessionOwnershipState>
): EventOwnershipResolution {
  const sid = typeof ev.sessionId === "string" ? ev.sessionId.trim() : "";
  if (sid) {
    const sessState = sessionMap.get(sid);
    if (sessState?.status === "conflict") {
      return { status: "conflict" };
    }
  } else if (anonTraceMap) {
    const tid = typeof ev.traceId === "string" ? ev.traceId.trim() : "";
    if (tid && anonTraceMap.get(tid)?.status === "conflict") {
      return { status: "conflict" };
    }
  }

  const explicitCwd = extractEventProjectCwd(ev);
  if (explicitCwd) {
    return {
      status: "unique",
      cwd: explicitCwd,
      cwdNorm: normalizeCompareCwd(explicitCwd)
    };
  }

  if (sid) {
    const sessState = sessionMap.get(sid);
    if (sessState?.status === "unique") {
      return sessState;
    }
  } else if (anonTraceMap) {
    const tid = typeof ev.traceId === "string" ? ev.traceId.trim() : "";
    const traceState = tid ? anonTraceMap.get(tid) : undefined;
    if (traceState?.status === "unique") {
      return traceState;
    }
  }

  return { status: "unknown" };
}

/**
 * 当主读取使用了较小 limit 或禁用归档（或活跃文件不存在仅余轮转归档）时，
 * 无条件执行全量只读预扫描（上限 MAX_EVENTS_SAFETY_CAP = 200000）以还原完整 Session 归属与共享目录检测。
 */
export function loadFullHistoryEventsForOwnership(opts: {
  cwd: string;
  obsCfg?: Record<string, unknown>;
  obsMod: Pick<ObservabilityPkgModule, "openProjectTelemetryReadOnly">;
  env?: NodeJS.ProcessEnv;
  telemetrySnap: ReturnType<ObservabilityPkgModule["openProjectTelemetryReadOnly"]>;
  requestedLimit?: number;
  includeArchives?: boolean;
}): RawTelemetryEvent[] {
  const requestedLimit = opts.requestedLimit ?? MAX_EVENTS_SAFETY_CAP;
  const includeArchives = opts.includeArchives !== false;
  if (
    requestedLimit < MAX_EVENTS_SAFETY_CAP ||
    !includeArchives ||
    opts.telemetrySnap.events.length === 0
  ) {
    return opts.obsMod.openProjectTelemetryReadOnly({
      cwd: opts.cwd,
      storage: typeof opts.obsCfg?.storage === "string" ? opts.obsCfg.storage : undefined,
      rootDir: typeof opts.obsCfg?.rootDir === "string" ? opts.obsCfg.rootDir : undefined,
      env: opts.env,
      limit: MAX_EVENTS_SAFETY_CAP,
      includeArchives: true
    }).events;
  }
  return opts.telemetrySnap.events;
}

export function loadProjectTelemetryMeta(
  ctx: ObservabilityServiceContext,
  resolvedCwd: string,
  configMod: EquaxisConfigPkgModule,
  obsMod: ObservabilityPkgModule
) {
  const env = ctx.env ?? process.env;
  const layers = configMod.loadEquaxisConfigLayers(resolvedCwd, {
    globalConfigPath: globalConfigPathFromContext(ctx)
  });
  const obsCfg = layers.effective?.observability ?? {};
  const rawTelemetrySnap = obsMod.openProjectTelemetryReadOnly({
    cwd: resolvedCwd,
    storage: obsCfg.storage,
    rootDir: obsCfg.rootDir,
    env,
    limit: MAX_EVENTS_SAFETY_CAP,
    includeArchives: true
  });
  return { obsCfg, rawTelemetrySnap };
}

function isExternalMemoryRoot(resolvedCwd: string, memCfg?: Record<string, unknown>): boolean {
  const rawRoot = memCfg?.rootDir;
  if (typeof rawRoot !== "string" || !rawRoot.trim()) return false;
  const trimmed = rawRoot.trim();
  const relNorm = trimmed.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (!relNorm || relNorm === ".equaxis/memory" || relNorm === ".pi/memory") return false;
  const resolvedRoot =
    path.isAbsolute(trimmed) || /^([A-Za-z]:[\\/]|[\\/]{2})/.test(trimmed)
      ? path.resolve(trimmed)
      : path.resolve(resolvedCwd, trimmed);
  const rel = path.relative(path.resolve(resolvedCwd), resolvedRoot);
  return rel.startsWith("..") || path.isAbsolute(rel);
}

export interface AuxiliaryAccessCheckResult {
  allowed: boolean;
  isSharedDir: boolean;
  telemetryDir: string;
  sessionMap: Map<string, SessionOwnershipState>;
  targetCwdNorm: string;
}

/**
 * 校验 LLM Payload 与 Memory Transcript 等辅助读路径的项目同源权限：
 * 在共享遥测/记忆目录下严格 fail-closed，要求 sessionId 与 traceId 无冲突且全部命中事件明确归属当前项目。
 */
export function verifyProjectTraceAuxiliaryAccess(opts: {
  cwd: string;
  obsCfg?: Record<string, unknown>;
  memCfg?: Record<string, unknown>;
  obsMod: Pick<ObservabilityPkgModule, "openProjectTelemetryReadOnly" | "resolveGitCommonRoot">;
  env?: NodeJS.ProcessEnv;
  traceId?: string;
  sessionId?: string;
}): AuxiliaryAccessCheckResult {
  const resolvedCwd = path.resolve(opts.cwd);
  const targetCwdNorm = normalizeCompareCwd(resolvedCwd);
  const fullSnap = opts.obsMod.openProjectTelemetryReadOnly({
    cwd: resolvedCwd,
    storage: typeof opts.obsCfg?.storage === "string" ? opts.obsCfg.storage : undefined,
    rootDir: typeof opts.obsCfg?.rootDir === "string" ? opts.obsCfg.rootDir : undefined,
    env: opts.env,
    limit: MAX_EVENTS_SAFETY_CAP,
    includeArchives: true
  });
  const rawRegList = readRegressionsFileSafe(path.join(fullSnap.dir, REGRESSIONS_FILE_NAME));
  const isSharedDir =
    detectSharedTelemetryDirectory({
      cwd: resolvedCwd,
      telemetryDir: fullSnap.dir,
      obsCfg: opts.obsCfg,
      events: fullSnap.events,
      regressions: rawRegList,
      obsMod: opts.obsMod
    }) || isExternalMemoryRoot(resolvedCwd, opts.memCfg);

  const sessionMap = buildSessionOwnershipMap(fullSnap.events);
  const anonTraceMap = buildAnonTraceOwnershipMap(fullSnap.events);
  const cleanSessionId = typeof opts.sessionId === "string" ? opts.sessionId.trim() : "";
  const rawTraceId = typeof opts.traceId === "string" ? opts.traceId.trim() : "";
  const baseTraceId = rawTraceId.replace(/#\d+$/, "").replace(/@.*$/, "").trim();

  if (cleanSessionId) {
    const sessState = sessionMap.get(cleanSessionId);
    if (sessState?.status === "conflict") {
      return { allowed: false, isSharedDir, telemetryDir: fullSnap.dir, sessionMap, targetCwdNorm };
    }
    if (sessState?.status === "unique" && sessState.cwdNorm !== targetCwdNorm) {
      return { allowed: false, isSharedDir, telemetryDir: fullSnap.dir, sessionMap, targetCwdNorm };
    }
  }

  if (!isSharedDir) {
    return { allowed: true, isSharedDir: false, telemetryDir: fullSnap.dir, sessionMap, targetCwdNorm };
  }

  if (!cleanSessionId && !baseTraceId) {
    return { allowed: false, isSharedDir: true, telemetryDir: fullSnap.dir, sessionMap, targetCwdNorm };
  }

  if (cleanSessionId) {
    const sessState = sessionMap.get(cleanSessionId);
    if (!sessState || sessState.status !== "unique" || sessState.cwdNorm !== targetCwdNorm) {
      return { allowed: false, isSharedDir: true, telemetryDir: fullSnap.dir, sessionMap, targetCwdNorm };
    }
  }

  if (baseTraceId) {
    const matchingEvents = fullSnap.events.filter((ev) => {
      const evTid = typeof ev.traceId === "string" ? ev.traceId.trim() : "";
      if (evTid !== baseTraceId) return false;
      if (!cleanSessionId) return true;
      const evSid = typeof ev.sessionId === "string" ? ev.sessionId.trim() : "";
      return evSid === cleanSessionId;
    });
    if (matchingEvents.length === 0) {
      return { allowed: false, isSharedDir: true, telemetryDir: fullSnap.dir, sessionMap, targetCwdNorm };
    }
    for (const ev of matchingEvents) {
      const resolved = resolveEventOwnership(ev, sessionMap, anonTraceMap);
      if (resolved.status !== "unique" || resolved.cwdNorm !== targetCwdNorm) {
        return { allowed: false, isSharedDir: true, telemetryDir: fullSnap.dir, sessionMap, targetCwdNorm };
      }
    }
  }

  return { allowed: true, isSharedDir: true, telemetryDir: fullSnap.dir, sessionMap, targetCwdNorm };
}
