import type { DesktopSessionInfo, SwarmOverviewSnapshot, SwarmWorkerCard } from "@shared/protocol";
import { deriveSessionTitleFromMessage, isPlaceholderSessionName } from "@shared/session-naming";
import { normalizeProjectPathKey } from "./sidebar-projects";

export interface ResolveSwarmCwdState {
  cwd?: string | null;
  activeSessionCwd?: string | null;
  activeSessionId?: string | null;
  sessions?: readonly Pick<DesktopSessionInfo, "id" | "cwd">[];
  swarmsById?: Record<string, { cwd?: string } | undefined>;
  activeSwarmId?: string | null;
}

/**
 * 解析 Swarm 协作的真实工作区目录：优先 Swarm 自身 cwd → 当前活跃会话 cwd → activeSessionCwd → 工作区 cwd。
 * 防止未归属/临时会话或跨项目视图下错把 workspace root 传给 Swarm Hub 导致既有 Worker 被覆盖清空。
 */
export function resolveSwarmCwd(
  state: ResolveSwarmCwdState,
  swarmId?: string | null
): string | undefined {
  const targetId = (swarmId || state.activeSwarmId || "").trim();
  const swarmCwd = targetId ? state.swarmsById?.[targetId]?.cwd?.trim() : "";
  if (swarmCwd) return swarmCwd;
  const sid = state.activeSessionId?.trim();
  const matchedSessionCwd = sid ? state.sessions?.find((s) => s.id === sid)?.cwd?.trim() : "";
  if (matchedSessionCwd) return matchedSessionCwd;
  const sessionCwd = state.activeSessionCwd?.trim();
  if (sessionCwd) return sessionCwd;
  const wsCwd = state.cwd?.trim();
  return wsCwd || undefined;
}

export interface ParsedSwarmWorkerSession {
  workerName: string;
  swarmId: string;
  parent?: string;
  depth?: number;
}

const SWARM_WORKER_PROMPT_RE =
  /^You are "([^"]+)" in Equaxis Swarm "([^"]+)"(?:\s*\(parent:\s*@([^,)]+),\s*depth:\s*(\d+)\))?/i;

/**
 * 解析并识别内部 Swarm Worker 自动生成的子会话（标题格式形如 `You are "<worker>" in Equaxis Swarm "<swarmId>"`）。
 * 非 Swarm 内部子会话返回 null。
 */
export function parseSwarmWorkerSession(
  session: Pick<DesktopSessionInfo, "id" | "name" | "firstMessage"> | null | undefined
): ParsedSwarmWorkerSession | null {
  if (!session) return null;
  const candidates = [session.firstMessage, session.name];
  for (const raw of candidates) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const match = SWARM_WORKER_PROMPT_RE.exec(trimmed);
    if (match) {
      const workerName = (match[1] || "").trim();
      const swarmId = (match[2] || "default").trim();
      if (!workerName) continue;
      const parent = match[3]?.trim();
      const depthNum = match[4] ? Number.parseInt(match[4], 10) : undefined;
      return {
        workerName,
        swarmId,
        ...(parent ? { parent } : {}),
        ...(typeof depthNum === "number" && Number.isFinite(depthNum) ? { depth: depthNum } : {})
      };
    }
  }
  return null;
}

/** 判断一条会话是否属于 Swarm Worker 内部派生子会话 */
export function isSwarmWorkerSession(
  session: Pick<DesktopSessionInfo, "id" | "name" | "firstMessage"> | null | undefined
): boolean {
  return parseSwarmWorkerSession(session) !== null;
}

/**
 * 根据 Worker 快照元信息精确匹配其对应的本地历史会话记录：
 * 优先级：1. `worker.sessionId` 匹配 `s.id` → 2. `worker.sessionFile` 匹配 `s.path` → 3. Worker 名称与 `swarmId` 匹配。
 */
export function findSessionForSwarmWorker(
  sessions: readonly DesktopSessionInfo[],
  worker: Pick<SwarmWorkerCard, "name" | "sessionId" | "sessionFile">,
  swarmId?: string
): DesktopSessionInfo | null {
  if (!Array.isArray(sessions) || sessions.length === 0) return null;

  if (worker.sessionId) {
    const byId = sessions.find((s) => s.id === worker.sessionId);
    if (byId) return byId;
  }

  if (worker.sessionFile) {
    const normFile = normalizeProjectPathKey(worker.sessionFile);
    if (normFile) {
      const byPath = sessions.find((s) => normalizeProjectPathKey(s.path) === normFile);
      if (byPath) return byPath;
    }
  }

  const targetName = (worker.name || "").trim().toLowerCase();
  const targetSwarm = (swarmId || "").trim().toLowerCase();
  let bestSameSwarm: DesktopSessionInfo | null = null;
  let bestAnySwarm: DesktopSessionInfo | null = null;

  for (const s of sessions) {
    const parsed = parseSwarmWorkerSession(s);
    if (!parsed || parsed.workerName.toLowerCase() !== targetName) continue;
    if (targetSwarm && parsed.swarmId.toLowerCase() === targetSwarm) {
      if (!bestSameSwarm || (s.updatedAt || "") > (bestSameSwarm.updatedAt || "")) {
        bestSameSwarm = s;
      }
    } else if (!bestAnySwarm || (s.updatedAt || "") > (bestAnySwarm.updatedAt || "")) {
      bestAnySwarm = s;
    }
  }

  return bestSameSwarm ?? bestAnySwarm;
}

function sortUpdatedDesc<T extends { updatedAt?: string }>(list: readonly T[]): T[] {
  return [...list].sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
}

function baseProjectPathKey(rawPath?: string | null): string {
  const norm = normalizeProjectPathKey(rawPath || "");
  if (!norm) return "";
  const idx = norm.search(/\/(?:\.(?:pi|equaxis)\/(?:runtime\/worktrees|companion\/workspaces)|\.worktrees|\.equaxis\/worktrees)(?:\/|$)/);
  return idx > 0 ? norm.slice(0, idx) : norm;
}

/**
 * 从 Swarm 子会话一键返回主对话：优先恢复记忆的 `preferredMainId`，其次同工作区最近普通会话，兜底任意最新普通会话。
 */
export function findReturnMainSession(
  sessions: readonly DesktopSessionInfo[],
  currentSession: Pick<DesktopSessionInfo, "id" | "cwd"> | null | undefined,
  preferredMainId?: string | null
): DesktopSessionInfo | null {
  const normalSessions = sessions.filter((s) => !isSwarmWorkerSession(s));
  if (normalSessions.length === 0) return null;

  if (preferredMainId) {
    const preferred = normalSessions.find((s) => s.id === preferredMainId);
    if (preferred) return preferred;
  }

  const targetNormCwd = baseProjectPathKey(currentSession?.cwd);
  const sorted = sortUpdatedDesc(normalSessions);
  if (targetNormCwd) {
    const sameProject = sorted.find((s) => normalizeProjectPathKey(s.cwd || "") === targetNormCwd);
    if (sameProject) return sameProject;
  }
  return sorted[0] ?? null;
}

/** 按与后端 extension 一致的规则推导会话默认 Swarm ID（`s-<12位sessionId>`） */
export function buildSessionDefaultSwarmId(sessionId?: string | null): string | null {
  const raw = (sessionId ?? "").trim();
  if (!raw) return null;
  const cleaned = raw.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned ? `s-${cleaned.slice(0, 12)}` : null;
}

/** 判断指定 Swarm 是否归属于目标会话（协调者会话、派生 Worker 子会话或会话专属默认 swarmId） */
export function doesSwarmBelongToSession(
  swarm: SwarmOverviewSnapshot | null | undefined,
  sessionId: string,
  workerMeta?: ParsedSwarmWorkerSession | null
): boolean {
  if (!swarm || !sessionId) return false;
  if (workerMeta && swarm.swarmId === workerMeta.swarmId) return true;
  if (swarm.sessionId && swarm.sessionId === sessionId) return true;
  if (swarm.workers.some((w) => w.sessionId === sessionId)) return true;
  if (!swarm.sessionId && swarm.swarmId === buildSessionDefaultSwarmId(sessionId)) return true;
  return false;
}

function getSessionOwnedSwarms(
  swarmsById: Record<string, SwarmOverviewSnapshot | undefined>,
  sessionId: string,
  sessions?: readonly DesktopSessionInfo[]
): SwarmOverviewSnapshot[] {
  const workerMeta = parseSwarmWorkerSession(sessions?.find((s) => s.id === sessionId));
  return sortUpdatedDesc(
    Object.values(swarmsById).filter(
      (s): s is SwarmOverviewSnapshot => Boolean(s) && doesSwarmBelongToSession(s, sessionId, workerMeta)
    )
  );
}

/** 按当前活跃会话严格解析应展示的 Swarm；当前会话无 Swarm 时返回 null，不跨会话回退 */
export function resolveSessionActiveSwarm(params: {
  swarmsById: Record<string, SwarmOverviewSnapshot | undefined>;
  activeSwarmId?: string | null;
  activeSessionId?: string | null;
  sessions?: readonly DesktopSessionInfo[];
}): SwarmOverviewSnapshot | null {
  const { swarmsById, activeSwarmId, activeSessionId, sessions } = params;
  const selected = activeSwarmId ? swarmsById[activeSwarmId] ?? null : null;
  if (!activeSessionId) {
    const allSwarms = sortUpdatedDesc(Object.values(swarmsById).filter((s): s is SwarmOverviewSnapshot => Boolean(s)));
    return selected ?? allSwarms.find((s) => s.workers.some((w) => w.state !== "killed")) ?? allSwarms[0] ?? null;
  }

  const activeSessionObj = sessions?.find((s) => s.id === activeSessionId);
  const workerMeta = parseSwarmWorkerSession(activeSessionObj);
  if (selected && (doesSwarmBelongToSession(selected, activeSessionId, workerMeta) || !selected.sessionId)) {
    return selected;
  }
  const sessionSwarms = getSessionOwnedSwarms(swarmsById, activeSessionId, sessions);
  return sessionSwarms.find((s) => s.workers.some((w) => w.state !== "killed")) ?? sessionSwarms[0] ?? null;
}

/** 筛选当前会话可切换的 Swarm 列表（无会话上下文时返回全量，切换会话时仅展示本会话 Swarm） */
export function filterSwarmsForSession(params: {
  swarmsById: Record<string, SwarmOverviewSnapshot | undefined>;
  activeSessionId?: string | null;
  sessions?: readonly DesktopSessionInfo[];
  activeSwarm?: SwarmOverviewSnapshot | null;
}): SwarmOverviewSnapshot[] {
  const { swarmsById, activeSessionId, sessions, activeSwarm } = params;
  if (!activeSessionId) {
    return sortUpdatedDesc(Object.values(swarmsById).filter((s): s is SwarmOverviewSnapshot => Boolean(s)));
  }
  const list = getSessionOwnedSwarms(swarmsById, activeSessionId, sessions);
  if (activeSwarm && !list.some((s) => s.swarmId === activeSwarm.swarmId)) {
    list.unshift(activeSwarm);
  }
  return list;
}

export interface ActiveSessionSwarmInfo {
  swarmId: string;
  workingCount: number;
  totalWorkers: number;
}

const TEMP_TITLE_RE = /^(?:新对话|新会话|临时.*|未命名.*|new (?:chat|session)|untitled.*)$/i;

function hasRealTitle(s: Pick<DesktopSessionInfo, "id" | "name" | "firstMessage">): boolean {
  const n = s.name?.trim();
  if (n && !isPlaceholderSessionName(n, s.id) && !TEMP_TITLE_RE.test(n)) return true;
  const d = deriveSessionTitleFromMessage(s.firstMessage);
  return Boolean(d && !TEMP_TITLE_RE.test(d));
}

/**
 * 收集各主会话名下仍在后台运行的 Swarm 活跃信息（仅保留 `workingCount > 0`），用于侧边栏保活指示。
 */
export function collectActiveSwarmInfoBySession(
  swarmsById: Record<string, SwarmOverviewSnapshot | undefined> | null | undefined,
  sessions: readonly DesktopSessionInfo[] | null | undefined
): Map<string, ActiveSessionSwarmInfo> {
  const out = new Map<string, ActiveSessionSwarmInfo>();
  if (!swarmsById || !sessions?.length) return out;
  const allSwarms = sortUpdatedDesc(Object.values(swarmsById).filter((s): s is SwarmOverviewSnapshot => Boolean(s?.swarmId)));
  if (!allSwarms.length) return out;

  const byId = new Map(sessions.map((s) => [s.id, s]));
  const normals = sortUpdatedDesc(sessions.filter((s) => !isSwarmWorkerSession(s)));
  const projectCounts = new Map<string, number>();
  const unowned: Array<{ swarm: SwarmOverviewSnapshot; info: ActiveSessionSwarmInfo }> = [];

  for (const swarm of allSwarms) {
    const key = baseProjectPathKey(swarm.cwd) || (swarm.sessionId ? baseProjectPathKey(byId.get(swarm.sessionId)?.cwd) : "");
    if (key) projectCounts.set(key, (projectCounts.get(key) ?? 0) + 1);
    const workers = swarm.workers ?? [];
    const workingCount = workers.filter((w) => w.state === "working").length;
    if (workingCount <= 0) continue;
    const info = { swarmId: swarm.swarmId, workingCount, totalWorkers: workers.filter((w) => w.state !== "killed").length };
    const owner = swarm.sessionId?.trim();
    if (owner) {
      if (byId.has(owner) && !out.has(owner)) out.set(owner, info);
    } else {
      unowned.push({ swarm, info });
    }
  }

  for (const { swarm, info } of unowned) {
    const hit = normals.find(
      (s) => !out.has(s.id) && (swarm.swarmId === `s-${s.id.slice(0, 12)}` || swarm.swarmId === buildSessionDefaultSwarmId(s.id))
    );
    if (hit) out.set(hit.id, info);
    else if (swarm.swarmId === "default") {
      const key = baseProjectPathKey(swarm.cwd);
      if (!key || projectCounts.get(key) !== 1) continue;
      const cand = normals.find((s) => !out.has(s.id) && baseProjectPathKey(s.cwd) === key && hasRealTitle(s));
      if (cand) out.set(cand.id, info);
    }
  }
  return out;
}
