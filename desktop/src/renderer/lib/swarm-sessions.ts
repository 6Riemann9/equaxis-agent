import type { DesktopSessionInfo, SwarmWorkerCard } from "@shared/protocol";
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

  const currentNormCwd = normalizeProjectPathKey(currentSession?.cwd || "");
  const worktreeSuffixIdx = currentNormCwd.search(
    /\/(?:\.pi\/runtime\/worktrees|\.worktrees|\.equaxis\/worktrees)(?:\/|$)/
  );
  const targetNormCwd =
    worktreeSuffixIdx > 0 ? currentNormCwd.slice(0, worktreeSuffixIdx) : currentNormCwd;
  const sorted = [...normalSessions].sort((a, b) =>
    (b.updatedAt || "").localeCompare(a.updatedAt || "")
  );
  if (targetNormCwd) {
    const sameProject = sorted.find((s) => normalizeProjectPathKey(s.cwd || "") === targetNormCwd);
    if (sameProject) return sameProject;
  }
  return sorted[0] ?? null;
}
