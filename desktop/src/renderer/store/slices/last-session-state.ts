import type {
  DesktopSessionInfo,
  RegisteredProjectItem,
  SessionMetaOverride,
  TopNavMode
} from "@shared/protocol";
import { resolveSessionMode } from "../../lib/session-order";
import { isSwarmWorkerSession } from "../../lib/swarm-sessions";
import { normalizeClientPath } from "./types";

export const LAST_SESSION_STORAGE_KEY = "equaxis.desktop.lastSessionState.v1";

export interface PersistedLastSessionState {
  cwd?: string;
  topMode?: TopNavMode;
  activeSessionId?: string | null;
  lastActiveSessionByMode?: {
    chat?: string | null;
    code?: string | null;
  };
}

function readWindowSearchSafe(): string {
  try {
    if (typeof window === "undefined") return "";
    return typeof window.location?.search === "string" ? window.location.search : "";
  } catch {
    return "";
  }
}

export function hasScopedWindowLaunchParams(search?: string): boolean {
  const raw = typeof search === "string" ? search : readWindowSearchSafe();
  if (!raw) return false;
  try {
    const params = new URLSearchParams(raw.startsWith("?") ? raw.slice(1) : raw);
    return Boolean(params.get("session")?.trim() || params.get("project")?.trim());
  } catch {
    return false;
  }
}

function sanitizeLastActiveByMode(
  raw: unknown
): PersistedLastSessionState["lastActiveSessionByMode"] | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const out: NonNullable<PersistedLastSessionState["lastActiveSessionByMode"]> = {};
  if ("chat" in rec) {
    out.chat = typeof rec.chat === "string" && rec.chat.trim() ? rec.chat.trim() : null;
  }
  if ("code" in rec) {
    out.code = typeof rec.code === "string" && rec.code.trim() ? rec.code.trim() : null;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function readLastSessionState(): PersistedLastSessionState | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(LAST_SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    const out: PersistedLastSessionState = {};
    if (typeof rec.cwd === "string" && rec.cwd.trim()) {
      out.cwd = rec.cwd.trim();
    }
    if (rec.topMode === "chat" || rec.topMode === "code") {
      out.topMode = rec.topMode;
    }
    if ("activeSessionId" in rec) {
      out.activeSessionId =
        typeof rec.activeSessionId === "string" && rec.activeSessionId.trim()
          ? rec.activeSessionId.trim()
          : null;
    }
    const byMode = sanitizeLastActiveByMode(rec.lastActiveSessionByMode);
    if (byMode) {
      out.lastActiveSessionByMode = byMode;
    }
    return Object.keys(out).length > 0 ? out : null;
  } catch {
    // catch-ok: localStorage 不可用或 JSON 损坏时跳过恢复上次会话
    return null;
  }
}

export function persistLastSessionState(patch: Partial<PersistedLastSessionState>): void {
  if (hasScopedWindowLaunchParams()) return;
  try {
    if (typeof localStorage === "undefined") return;
    const prev = readLastSessionState() ?? {};
    const next: PersistedLastSessionState = { ...prev };

    if (patch.cwd !== undefined) {
      const trimmed = typeof patch.cwd === "string" ? patch.cwd.trim() : "";
      if (trimmed) {
        next.cwd = trimmed;
      } else {
        delete next.cwd;
      }
    }
    if (patch.topMode === "chat" || patch.topMode === "code") {
      next.topMode = patch.topMode;
    }
    if ("activeSessionId" in patch) {
      next.activeSessionId =
        typeof patch.activeSessionId === "string" && patch.activeSessionId.trim()
          ? patch.activeSessionId.trim()
          : null;
    }
    if (patch.lastActiveSessionByMode !== undefined) {
      const mergedByMode = {
        ...(prev.lastActiveSessionByMode ?? {}),
        ...patch.lastActiveSessionByMode
      };
      next.lastActiveSessionByMode = mergedByMode;
    }

    localStorage.setItem(LAST_SESSION_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // catch-ok: localStorage 不可用或配额超限时静默跳过持久化
  }
}

export function resolveStartupWorkspaceCwd(params: {
  savedCwd?: string;
  defaultCwd: string;
  recentWorkspaces?: string[];
  registeredProjects?: RegisteredProjectItem[];
  hasExplicitLaunchTarget?: boolean;
}): string {
  if (params.hasExplicitLaunchTarget) {
    return params.defaultCwd;
  }
  const saved = typeof params.savedCwd === "string" ? params.savedCwd.trim() : "";
  if (!saved) {
    return params.defaultCwd;
  }
  const savedKey = normalizeClientPath(saved);
  if (!savedKey) {
    return params.defaultCwd;
  }
  const knownMissing = params.registeredProjects?.some(
    (proj) => proj.exists === false && normalizeClientPath(proj.path) === savedKey
  );
  if (knownMissing) {
    return params.defaultCwd;
  }
  const matchedProject = params.registeredProjects?.find(
    (proj) => proj.exists !== false && normalizeClientPath(proj.path) === savedKey
  );
  if (matchedProject) {
    return matchedProject.path;
  }
  const matchedRecent = params.recentWorkspaces?.find(
    (item) => normalizeClientPath(item) === savedKey
  );
  if (matchedRecent) {
    return matchedRecent;
  }
  if (params.defaultCwd && normalizeClientPath(params.defaultCwd) === savedKey) {
    return params.defaultCwd;
  }
  return params.defaultCwd;
}

export function pickStartupWorkspaceSession(params: {
  workspaceSessions: DesktopSessionInfo[];
  preferredSessionIds?: Array<string | null | undefined>;
}): DesktopSessionInfo | null {
  const { workspaceSessions, preferredSessionIds = [] } = params;
  for (const rawId of preferredSessionIds) {
    const id = typeof rawId === "string" ? rawId.trim() : "";
    if (!id) continue;
    const hit = workspaceSessions.find((s) => s.id === id);
    if (hit) return hit;
  }
  return workspaceSessions[0] ?? null;
}

export function pickStartupChatSession(params: {
  allSessions: DesktopSessionInfo[];
  sessionMeta: Record<string, SessionMetaOverride>;
  preferredSessionIds?: Array<string | null | undefined>;
}): DesktopSessionInfo | null {
  const { allSessions, sessionMeta, preferredSessionIds = [] } = params;
  const chatSessions = allSessions.filter(
    (s) =>
      resolveSessionMode(s.id, sessionMeta) === "chat" &&
      !sessionMeta[s.id]?.archived &&
      !isSwarmWorkerSession(s)
  );
  for (const rawId of preferredSessionIds) {
    const id = typeof rawId === "string" ? rawId.trim() : "";
    if (!id) continue;
    const hit = chatSessions.find((s) => s.id === id);
    if (hit) return hit;
  }
  return null;
}
