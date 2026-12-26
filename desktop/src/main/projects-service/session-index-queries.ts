import fs from "node:fs";
import path from "node:path";
import type {
  DesktopSessionInfo,
  GlobalSessionEntry,
  PermissionMode,
  SessionMetaOverride
} from "../../shared/protocol.js";
import {
  deriveSessionTitleFromMessage,
  isPlaceholderSessionName,
  stripEquaxisControlBlocks
} from "../../shared/session-naming.js";
import {
  SessionIndexStore,
  normalizeIndexPathKey,
  type IndexedSessionRecord
} from "../session-index.js";
import {
  isExistingDirectory,
  normalizePathForCompare,
  type StoredProjectRecord
} from "./paths-and-env.js";

function statFileSizeSafe(filePath: string | undefined): number {
  if (!filePath) return 0;
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

/**
 * 将 SessionIndexStore 索引记录映射为 DesktopSessionInfo。
 */
export function indexedSessionToDesktopInfo(
  record: IndexedSessionRecord,
  options?: {
    branch?: string;
    isRunning?: boolean;
    permissionMode?: PermissionMode;
  }
): DesktopSessionInfo {
  return {
    id: record.id,
    path: record.path,
    cwd: record.cwd,
    name: record.name,
    ...(options?.branch ? { branch: options.branch } : {}),
    createdAt: record.createdAt,
    updatedAt: record.modifiedAt,
    messageCount: record.messageCount,
    firstMessage: record.firstMessage,
    isRunning: Boolean(options?.isRunning),
    permissionMode: options?.permissionMode ?? "default"
  };
}

/**
 * 富化全量会话列表，标出「未归属/临时」「目录已失效」与已注册项目归属信息。
 * 支持注入 SessionIndexStore 复用已缓存元数据与 searchText 摘要加速检索，同时保持原有签名完全兼容。
 */
export function buildGlobalSessionEntries(params: {
  sessions: DesktopSessionInfo[];
  registeredProjects: StoredProjectRecord[];
  sessionMeta: Record<string, SessionMetaOverride>;
  scratchSessionsDir: string;
  sessionIndex?: SessionIndexStore;
  indexDbPath?: string;
  skipIndexSync?: boolean;
  preloadedIndexedByPathKey?: ReadonlyMap<string, IndexedSessionRecord>;
  query?: string;
  filter?: "all" | "unassigned" | "archived";
  limit?: number;
}): GlobalSessionEntry[] {
  const scratchCompare = normalizePathForCompare(params.scratchSessionsDir);
  const projectByPath = new Map<string, StoredProjectRecord>();
  for (const project of params.registeredProjects) {
    projectByPath.set(normalizePathForCompare(project.path), project);
  }

  const sessionPaths = params.preloadedIndexedByPathKey
    ? []
    : params.sessions
        .map((s) => s.path)
        .filter((p): p is string => typeof p === "string" && p.trim().length > 0);

  let ephemeralStore: SessionIndexStore | null = null;
  let activeStore: SessionIndexStore | null =
    !params.preloadedIndexedByPathKey && params.sessionIndex && !params.sessionIndex.isClosed()
      ? params.sessionIndex
      : null;

  if (!params.preloadedIndexedByPathKey && !activeStore && sessionPaths.length > 0) {
    const resolvedDbPath =
      params.indexDbPath?.trim() ||
      (params.scratchSessionsDir &&
      isExistingDirectory(path.dirname(path.resolve(params.scratchSessionsDir)))
        ? path.join(path.dirname(path.resolve(params.scratchSessionsDir)), "session-index.sqlite")
        : null);
    if (resolvedDbPath) {
      ephemeralStore = new SessionIndexStore({ dbPath: resolvedDbPath });
      activeStore = ephemeralStore;
    }
  }

  try {
    const indexedByPathKey = params.preloadedIndexedByPathKey
      ? params.preloadedIndexedByPathKey
      : activeStore
        ? params.skipIndexSync
          ? activeStore.getByPaths(sessionPaths)
          : activeStore.syncSessionFiles(sessionPaths).recordsByPathKey
        : new Map<string, IndexedSessionRecord>();

    const cwdExistsCache = new Map<string, boolean>();
    const enrichedWithSearch: Array<{ entry: GlobalSessionEntry; searchText: string }> = [];

    for (const session of params.sessions) {
      const cwd = session.cwd ?? "";
      const normalizedCwd = cwd ? normalizePathForCompare(cwd) : "";
      const isScratchSession = Boolean(normalizedCwd && normalizedCwd === scratchCompare);
      const matchedProject = normalizedCwd ? projectByPath.get(normalizedCwd) : undefined;

      let cwdExists = false;
      if (cwd && !isScratchSession) {
        const cachedExists = cwdExistsCache.get(normalizedCwd);
        if (cachedExists !== undefined) {
          cwdExists = cachedExists;
        } else {
          cwdExists = isExistingDirectory(cwd);
          cwdExistsCache.set(normalizedCwd, cwdExists);
        }
      }

      const isUnassigned = !matchedProject || isScratchSession || !cwdExists;
      const meta = params.sessionMeta[session.id];
      const indexed = session.path
        ? indexedByPathKey.get(normalizeIndexPathKey(session.path))
        : undefined;

      const fileSizeBytes = indexed ? indexed.fileSizeBytes : statFileSizeSafe(session.path);
      const resolvedFirstMessage = stripEquaxisControlBlocks(session.firstMessage) || indexed?.firstMessage || "";
      const derivedFromFirst = deriveSessionTitleFromMessage(resolvedFirstMessage);
      const baseName = !isPlaceholderSessionName(session.name, session.id)
        ? session.name
        : indexed?.name || derivedFromFirst || session.name;
      const resolvedName = meta?.customName?.trim() ? meta.customName.trim() : baseName;
      const resolvedMessageCount =
        session.messageCount > 0
          ? session.messageCount
          : (indexed?.messageCount ?? session.messageCount);

      const entry: GlobalSessionEntry = {
        ...session,
        name: resolvedName,
        firstMessage: resolvedFirstMessage,
        messageCount: resolvedMessageCount,
        isUnassigned,
        isScratchSession,
        cwdExists,
        ...(matchedProject
          ? {
              registeredProjectId: matchedProject.id,
              registeredProjectName: matchedProject.name,
              registeredProjectPath: matchedProject.path
            }
          : {}),
        ...(meta?.archived !== undefined ? { archived: meta.archived } : {}),
        ...(meta?.pinned !== undefined ? { pinned: meta.pinned } : {}),
        ...(meta?.customName !== undefined ? { customName: meta.customName } : {}),
        fileSizeBytes
      };

      enrichedWithSearch.push({
        entry,
        searchText: indexed?.searchText ?? ""
      });
    }

    let filtered = enrichedWithSearch;
    if (params.filter === "unassigned") {
      filtered = filtered.filter((item) => item.entry.isUnassigned);
    } else if (params.filter === "archived") {
      filtered = filtered.filter((item) => Boolean(item.entry.archived));
    }

    const q = params.query?.trim().toLowerCase();
    if (q) {
      const terms = q.split(/\s+/).filter(Boolean);
      if (terms.length > 0) {
        filtered = filtered.filter(({ entry, searchText }) => {
          const smallHaystack = `${entry.name} ${entry.customName ?? ""} ${entry.firstMessage} ${entry.cwd} ${entry.registeredProjectName ?? ""} ${entry.id}`.toLowerCase();
          let searchLower: string | null = null;
          for (const term of terms) {
            if (smallHaystack.includes(term)) continue;
            if (searchLower === null) searchLower = searchText.toLowerCase();
            if (!searchLower.includes(term)) return false;
          }
          return true;
        });
      }
    }

    const result = filtered.map((item) => item.entry);
    if (typeof params.limit === "number" && Number.isFinite(params.limit) && params.limit > 0) {
      return result.slice(0, Math.floor(params.limit));
    }
    return result;
  } finally {
    ephemeralStore?.close();
  }
}

function hasAnyQueryTermInMetadata(
  query: string,
  registeredProjects: StoredProjectRecord[],
  sessionMeta: Record<string, SessionMetaOverride>
): boolean {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return false;
  for (const proj of registeredProjects) {
    const nameLower = proj.name.toLowerCase();
    if (terms.some((term) => nameLower.includes(term))) return true;
  }
  for (const meta of Object.values(sessionMeta)) {
    if (!meta?.customName) continue;
    const customLower = meta.customName.toLowerCase();
    if (terms.some((term) => customLower.includes(term))) return true;
  }
  return false;
}

/**
 * 基于 SessionIndexStore 直接进行跨项目会话列表与全文摘要检索（避免全量重解析 .jsonl）。
 */
export function queryIndexedGlobalSessions(params: {
  registeredProjects: StoredProjectRecord[];
  sessionMeta: Record<string, SessionMetaOverride>;
  scratchSessionsDir: string;
  sessionIndex: SessionIndexStore;
  cwd?: string;
  query?: string;
  filter?: "all" | "unassigned" | "archived";
  fromMs?: number;
  toMs?: number;
  limit?: number;
  sync?: boolean;
  sessionsRootDir?: string;
  piAgentHomeDir?: string;
}): GlobalSessionEntry[] {
  if (params.sync !== false) {
    params.sessionIndex.syncAllSessions({
      sessionsRootDir: params.sessionsRootDir,
      piAgentHomeDir: params.piAgentHomeDir
    });
  }

  const trimmedQuery = params.query?.trim() ?? "";
  const canPreFilterInIndex =
    Boolean(trimmedQuery) &&
    !hasAnyQueryTermInMetadata(trimmedQuery, params.registeredProjects, params.sessionMeta);
  const canPushLimitToIndex =
    (!params.filter || params.filter === "all") &&
    (!trimmedQuery || canPreFilterInIndex);
  const sqlLimit =
    canPushLimitToIndex && typeof params.limit === "number" && Number.isFinite(params.limit) && params.limit > 0
      ? Math.floor(params.limit)
      : undefined;

  const indexedRecords = canPreFilterInIndex
    ? params.sessionIndex.searchIndexedSessions({
        query: trimmedQuery,
        cwd: params.cwd,
        fromMs: params.fromMs,
        toMs: params.toMs,
        ...(sqlLimit !== undefined ? { limit: sqlLimit } : {})
      })
    : params.sessionIndex.listIndexedSessions({
        cwd: params.cwd,
        fromMs: params.fromMs,
        toMs: params.toMs,
        ...(sqlLimit !== undefined ? { limit: sqlLimit } : {})
      });

  const preloadedIndexedByPathKey = new Map<string, IndexedSessionRecord>();
  const sessions = indexedRecords.map((rec) => {
    preloadedIndexedByPathKey.set(normalizeIndexPathKey(rec.path), rec);
    return indexedSessionToDesktopInfo(rec);
  });
  return buildGlobalSessionEntries({
    sessions,
    registeredProjects: params.registeredProjects,
    sessionMeta: params.sessionMeta,
    scratchSessionsDir: params.scratchSessionsDir,
    sessionIndex: params.sessionIndex,
    skipIndexSync: true,
    preloadedIndexedByPathKey,
    query: trimmedQuery || undefined,
    filter: params.filter,
    limit: params.limit
  });
}

/**
 * 异步版基于索引的跨项目会话列表与检索，并按需利用 15s TTL 单飞去重缓存补充 Git 分支名。
 */
export async function listGlobalSessionsFromIndex(params: {
  registeredProjects: StoredProjectRecord[];
  sessionMeta: Record<string, SessionMetaOverride>;
  scratchSessionsDir: string;
  sessionIndex: SessionIndexStore;
  cwd?: string;
  query?: string;
  filter?: "all" | "unassigned" | "archived";
  limit?: number;
  sync?: boolean;
  resolveBranches?: boolean;
  sessionsRootDir?: string;
  piAgentHomeDir?: string;
}): Promise<GlobalSessionEntry[]> {
  const entries = queryIndexedGlobalSessions(params);
  if (params.resolveBranches === false || entries.length === 0) {
    return entries;
  }

  const uniqueExistingCwds = [
    ...new Set(entries.filter((e) => e.cwd && e.cwdExists).map((e) => e.cwd))
  ];
  const branchMap = new Map<string, string | undefined>();
  await Promise.all(
    uniqueExistingCwds.map(async (dir) => {
      branchMap.set(normalizePathForCompare(dir), await params.sessionIndex.resolveCachedGitBranch(dir));
    })
  );

  return entries.map((entry) => {
    if (entry.branch || !entry.cwd || !entry.cwdExists) return entry;
    const branch = branchMap.get(normalizePathForCompare(entry.cwd));
    return branch ? { ...entry, branch } : entry;
  });
}
