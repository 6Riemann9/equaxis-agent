import fs from "node:fs";
import path from "node:path";
import type {
  ExecutionEnv,
  GlobalSessionEntry,
  PermissionMode,
  ProjectConfigData,
  ProjectConfigPatch,
  RegisteredProjectItem,
  SessionDetailPayload,
  SessionExportResult,
  SessionSearchHit,
  SessionSearchParams,
  SessionSearchResult
} from "../../shared/protocol.js";
import { isSameFsPath } from "../../shared/path-utils.js";
import type { AgentBridge } from "../agent-bridge.js";
import { listSessionMeta, removeSessionMetaEntries } from "../desktop-extras.js";
import {
  buildGlobalSessionEntries,
  deleteSessionFileSafe,
  enrichRegisteredProjects,
  formatSessionExport,
  getPiEncodedSessionDir,
  getProjectConfig,
  indexedSessionToDesktopInfo,
  isInternalCompanionWorkspacePath,
  isRootFilesystemPath,
  normalizePathForCompare,
  readProjectRegistry,
  reassignSessionFileSafe,
  removeProjectsFromRegistry,
  updateProjectConfig,
  updateProjectInRegistry,
  upsertProjectInRegistry
} from "../projects-service.js";
import type { SessionIndexService } from "../session-index-service.js";
import { normalizeIndexPathKey } from "../session-index.js";
import type { WorkspaceAuthManager } from "./workspace-auth.js";
import type { QueueOwner } from "../../shared/pending-queues.js";
import { forgetPendingQueues, updatePendingQueuePathOnReassign } from "./pending-queues.js";

export interface ProjectSessionHandlerContext {
  repoRoot: string;
  settingsFile?: string;
  projectsFile: string;
  uiStateFile: string;
  scratchSessionsDir: string;
  piAgentHomeDir?: string;
  pickDirectoryImpl?: () => Promise<string | null>;
  workspaceAuth: WorkspaceAuthManager;
  agentBridge: AgentBridge;
  sessionIndexService: SessionIndexService;
}

export async function projectsListOperation(
  ctx: ProjectSessionHandlerContext
): Promise<RegisteredProjectItem[]> {
  const sessions = await ctx.agentBridge.sessionsList({
    includeBranch: false,
    includeHub: false
  });
  // Project membership may change while the session index is being read.
  return enrichRegisteredProjects(readProjectRegistry(ctx.projectsFile), sessions);
}

export async function projectsAddOperation(
  ctx: ProjectSessionHandlerContext,
  params?: { path?: string; name?: string; createIfMissing?: boolean }
): Promise<{
  project: RegisteredProjectItem | null;
  projects: RegisteredProjectItem[];
  canceled?: boolean;
}> {
  let targetPath = params?.path?.trim() ?? "";
  if (!targetPath) {
    if (!ctx.pickDirectoryImpl) {
      throw new Error("Project path is required when directory picker is unavailable");
    }
    const picked = await ctx.pickDirectoryImpl();
    if (!picked) {
      return { project: null, projects: await projectsListOperation(ctx), canceled: true };
    }
    targetPath = picked;
  }

  if (targetPath.includes("\0")) {
    throw new Error("Invalid project path containing NUL character");
  }

  const resolved = path.resolve(targetPath);
  if (ctx.workspaceAuth.isScratchWorkspace(resolved)) {
    throw new Error("Scratch sessions directory cannot be registered as a project");
  }
  if (isRootFilesystemPath(resolved)) {
    throw new Error("Filesystem root directory cannot be registered as a project");
  }
  if (isInternalCompanionWorkspacePath(resolved)) {
    throw new Error("Companion internal workspace directory cannot be registered as a project");
  }

  if (fs.existsSync(resolved)) {
    if (!fs.statSync(resolved).isDirectory()) {
      throw new Error(`Target path already exists as a file: ${resolved}`);
    }
  } else if (params?.createIfMissing === true) {
    const rootDir = path.parse(resolved).root;
    if (rootDir && !fs.existsSync(rootDir)) {
      throw new Error(`Target drive or root does not exist: ${rootDir}`);
    }
    fs.mkdirSync(resolved, { recursive: true });
  }

  const { record } = upsertProjectInRegistry({
    projectPath: resolved,
    name: params?.name,
    touchLastOpened: true,
    requireExistingDir: true,
    projectsFile: ctx.projectsFile
  });
  ctx.workspaceAuth.authorizeWorkspace(resolved);
  const list = await projectsListOperation(ctx);
  const key = normalizePathForCompare(record.path);
  const enriched = list.find((item) => normalizePathForCompare(item.path) === key) ?? null;
  return { project: enriched, projects: list };
}

export async function projectsUpdateOperation(
  ctx: ProjectSessionHandlerContext,
  params: { projectPath: string; name?: string; pinned?: boolean }
): Promise<RegisteredProjectItem[]> {
  updateProjectInRegistry({
    projectPath: params.projectPath,
    name: params.name,
    pinned: params.pinned,
    projectsFile: ctx.projectsFile
  });
  return await projectsListOperation(ctx);
}

export async function projectsRemoveOperation(
  ctx: ProjectSessionHandlerContext,
  params: { projectPath?: string; projectPaths?: string[]; pruneMissing?: boolean }
): Promise<RegisteredProjectItem[]> {
  const { removedPaths } = removeProjectsFromRegistry(params ?? {}, ctx.projectsFile);
  if (removedPaths.length > 0) {
    if (typeof ctx.workspaceAuth.revokeProjectAuthorizations === "function") {
      ctx.workspaceAuth.revokeProjectAuthorizations(removedPaths);
    } else {
      const removedKeys = new Set(
        removedPaths.map((p) => normalizePathForCompare(path.resolve(p)))
      );
      const recent = ctx.workspaceAuth.recentWorkspaces;
      for (let i = recent.length - 1; i >= 0; i -= 1) {
        if (removedKeys.has(normalizePathForCompare(recent[i]))) {
          recent.splice(i, 1);
        }
      }
    }
  }
  return await projectsListOperation(ctx);
}

export async function projectConfigGetOperation(
  ctx: ProjectSessionHandlerContext,
  params: { projectPath: string }
): Promise<ProjectConfigData> {
  const resolved = path.resolve(params.projectPath);
  const targetKey = normalizePathForCompare(resolved);
  const isRegistered = readProjectRegistry(ctx.projectsFile).some(
    (item) => normalizePathForCompare(item.path) === targetKey
  );
  if (!isRegistered) {
    ctx.workspaceAuth.assertAuthorizedWorkspace(resolved, "projectPath");
  }
  const availableModels = await ctx.agentBridge.modelsList({ cwd: resolved });
  return await getProjectConfig({
    projectPath: resolved,
    repoRoot: ctx.repoRoot,
    availableModels
  });
}

export async function projectConfigUpdateOperation(
  ctx: ProjectSessionHandlerContext,
  params: { projectPath: string; patch: ProjectConfigPatch }
): Promise<ProjectConfigData> {
  const projectPath = ctx.workspaceAuth.assertAuthorizedWorkspace(
    params.projectPath,
    "projectPath"
  );
  const availableModels = await ctx.agentBridge.modelsList({ cwd: projectPath });
  return await updateProjectConfig({
    projectPath,
    patch: params.patch,
    repoRoot: ctx.repoRoot,
    availableModels
  });
}

export async function sessionsListAllOperation(
  ctx: ProjectSessionHandlerContext,
  params?: { query?: string; filter?: "all" | "unassigned" | "archived" }
): Promise<GlobalSessionEntry[]> {
  const sessions = await ctx.agentBridge.sessionsList({
    includeBranch: false,
    includeHub: false
  });
  const registeredProjects = readProjectRegistry(ctx.projectsFile);
  const sessionMeta = listSessionMeta(ctx.uiStateFile);
  return buildGlobalSessionEntries({
    sessions,
    registeredProjects,
    sessionMeta,
    scratchSessionsDir: ctx.scratchSessionsDir,
    sessionIndex: ctx.sessionIndexService.getStore(),
    query: params?.query,
    filter: params?.filter
  });
}

/**
 * 基于常驻 SQLite FTS5 单例的全局历史会话全文检索 RPC（支持关键词、项目与时间过滤）。
 */
export async function sessionsSearchOperation(
  ctx: ProjectSessionHandlerContext,
  params: SessionSearchParams
): Promise<SessionSearchResult> {
  const startedAt = performance.now();
  const store = ctx.sessionIndexService.getStore();
  if (params?.sync !== false) {
    const activeSessions = await ctx.agentBridge.sessionsList({
      includeBranch: false,
      includeHub: false
    });
    const activePaths = activeSessions
      .map((s) => s.path)
      .filter((p): p is string => typeof p === "string" && p.trim().length > 0);
    if (activePaths.length > 0) {
      store.syncSessionFiles(activePaths);
    }
  }

  const registeredProjects = readProjectRegistry(ctx.projectsFile);
  const sessionMeta = listSessionMeta(ctx.uiStateFile);
  const trimmedQuery = typeof params?.query === "string" ? params.query.trim() : "";
  const cwdFilter = params?.projectPath?.trim() || params?.cwd?.trim() || undefined;
  const limit =
    typeof params?.limit === "number" && Number.isFinite(params.limit) && params.limit > 0
      ? Math.min(Math.floor(params.limit), 200)
      : 50;
  const fetchLimit = Math.min(limit * 3, 200);

  const ftsMatches = store.searchIndexedSessionsWithSnippets({
    query: trimmedQuery,
    cwd: cwdFilter,
    fromMs: params?.fromMs,
    toMs: params?.toMs,
    limit: fetchLimit
  });

  const matchMetaByPath = new Map(
    ftsMatches.map((m) => [normalizeIndexPathKey(m.record.path), m])
  );
  const candidateRecords = ftsMatches.map((m) => m.record);

  // 补充匹配项目注册别名或会话自定义标题但不在原始 .jsonl 文本中的条目
  if (trimmedQuery && candidateRecords.length < limit) {
    const terms = trimmedQuery.toLowerCase().split(/\s+/).filter(Boolean);
    const allIndexed = store.listIndexedSessions({
      cwd: cwdFilter,
      fromMs: params?.fromMs,
      toMs: params?.toMs
    });
    const projectByPath = new Map(
      registeredProjects.map((p) => [normalizePathForCompare(p.path), p.name])
    );
    for (const rec of allIndexed) {
      const key = normalizeIndexPathKey(rec.path);
      if (matchMetaByPath.has(key)) continue;
      const customName = sessionMeta[rec.id]?.customName ?? "";
      const projName = rec.cwd ? (projectByPath.get(normalizePathForCompare(rec.cwd)) ?? "") : "";
      if (!customName && !projName) continue;
      const hay = `${customName} ${projName} ${rec.name} ${rec.firstMessage} ${rec.cwd} ${rec.searchText}`.toLowerCase();
      if (!terms.every((t) => hay.includes(t))) continue;
      candidateRecords.push(rec);
      matchMetaByPath.set(key, {
        record: rec,
        snippet: rec.firstMessage || `${projName} · ${customName || rec.name}`.trim(),
        matchedField: "name",
        score: 60
      });
      if (candidateRecords.length >= fetchLimit) break;
    }
  }

  const enrichedEntries = buildGlobalSessionEntries({
    sessions: candidateRecords.map((rec) => indexedSessionToDesktopInfo(rec)),
    registeredProjects,
    sessionMeta,
    scratchSessionsDir: ctx.scratchSessionsDir,
    sessionIndex: store,
    skipIndexSync: true,
    filter: params?.filter
  });

  const hits: SessionSearchHit[] = enrichedEntries.slice(0, limit).map((session) => {
    const info = matchMetaByPath.get(normalizeIndexPathKey(session.path));
    return {
      session,
      snippet: info?.snippet || session.firstMessage || session.name,
      matchedField: info?.matchedField ?? "firstMessage",
      score: info?.score ?? 1
    };
  });

  return {
    hits,
    total: hits.length,
    elapsedMs: Number((performance.now() - startedAt).toFixed(2)),
    backend: store.backend,
    ftsEnabled: store.ftsEnabled
  };
}

export async function canRebindQueue(ctx: ProjectSessionHandlerContext, owner: QueueOwner) {
  let cwd: string;
  try {
    cwd = ctx.workspaceAuth.assertAuthorizedWorkspace(owner.cwd);
  } catch {
    // catch-ok: 未授权或目标工作区不可用时，不允许自动重绑待发队列
    return false;
  }
  if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) return false;
  const sessions = await ctx.agentBridge.sessionsList({ cwd, includeBranch: false });
  return sessions.some(
    (s) => s.id === owner.id && isSameFsPath(s.path, owner.path) && isSameFsPath(s.cwd, owner.cwd)
  );
}

export async function sessionsDeleteOperation(
  ctx: ProjectSessionHandlerContext,
  params: { sessionIds: string[] }
): Promise<{
  ok: boolean;
  deletedIds: string[];
  errors: Array<{ sessionId: string; error: string }>;
}> {
  const uniqueIds = [
    ...new Set(
      (Array.isArray(params?.sessionIds) ? params.sessionIds : [])
        .map((id) => (typeof id === "string" ? id.trim() : ""))
        .filter(Boolean)
    )
  ];
  if (uniqueIds.length === 0) {
    throw new Error("At least one sessionId is required");
  }

  const allSessions = await ctx.agentBridge.sessionsList({
    includeBranch: false,
    includeHub: false
  });
  const byId = new Map(allSessions.map((item) => [item.id, item]));
  const deletedIds: string[] = [];
  const errors: Array<{ sessionId: string; error: string }> = [];

  for (const sid of uniqueIds) {
    try {
      await ctx.agentBridge.stopAndForgetSession(sid);
      const info = byId.get(sid);
      if (info?.path && fs.existsSync(info.path)) {
        deleteSessionFileSafe(info.path, ctx.piAgentHomeDir);
        ctx.sessionIndexService.getStore().removePath(info.path);
      } else if (!info) {
        errors.push({ sessionId: sid, error: "Session not found" });
        continue;
      }
      deletedIds.push(sid);
    } catch (err) {
      errors.push({
        sessionId: sid,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }

  if (deletedIds.length > 0) {
    removeSessionMetaEntries(deletedIds, ctx.uiStateFile);
    if (ctx.settingsFile) {
      try {
        forgetPendingQueues(ctx.settingsFile, deletedIds);
      } catch (err) {
        console.warn(
          "[project-session-handlers] skipping corrupt pending-queues cleanup after session delete:",
          err instanceof Error ? err.message : String(err)
        );
      }
    }
  }

  return {
    ok: errors.length === 0,
    deletedIds,
    errors
  };
}

export async function sessionsReassignOperation(
  ctx: ProjectSessionHandlerContext,
  params: { sessionId: string; targetCwd: string }
): Promise<{ ok: boolean; session: GlobalSessionEntry }> {
  const sessionId = typeof params?.sessionId === "string" ? params.sessionId.trim() : "";
  if (!sessionId) {
    throw new Error("sessionId is required");
  }
  const targetCwd = ctx.workspaceAuth.assertAuthorizedWorkspace(params.targetCwd, "targetCwd");
  if (ctx.workspaceAuth.isScratchWorkspace(targetCwd)) {
    throw new Error("Cannot reassign session back to scratch folder as a target project");
  }

  const allSessions = await ctx.agentBridge.sessionsList({
    includeBranch: false,
    includeHub: false
  });
  const existing = allSessions.find((item) => item.id === sessionId);
  if (!existing) {
    throw new Error(`Session not found: ${sessionId}`);
  }

  await ctx.agentBridge.stopSessionRuntime(sessionId);
  let newPath: string;
  let newCwd: string;
  if (existing.path && fs.existsSync(existing.path)) {
    const moved = reassignSessionFileSafe({
      sessionPath: existing.path,
      targetCwd,
      piAgentHomeDir: ctx.piAgentHomeDir
    });
    newPath = moved.newPath;
    newCwd = moved.newCwd;
  } else {
    const destDir = getPiEncodedSessionDir(targetCwd, ctx.piAgentHomeDir);
    fs.mkdirSync(destDir, { recursive: true });
    const fileName = existing.path ? path.basename(existing.path) : `${sessionId}.jsonl`;
    newPath = path.join(destDir, fileName);
    newCwd = targetCwd;
    fs.writeFileSync(
      newPath,
      `${JSON.stringify({
        type: "session",
        version: 3,
        id: existing.id,
        timestamp: existing.createdAt,
        cwd: targetCwd
      })}\n`,
      "utf8"
    );
  }
  ctx.agentBridge.updateSessionPathAndCwd(sessionId, existing.path, newPath, newCwd);
  if (existing.path) ctx.sessionIndexService.getStore().removePath(existing.path);
  ctx.sessionIndexService.getStore().syncSessionFile(newPath);
  ctx.workspaceAuth.recordWorkspace(newCwd);
  if (ctx.settingsFile) {
    try {
      updatePendingQueuePathOnReassign(ctx.settingsFile, { id: sessionId, newPath });
    } catch (err) {
      console.warn(
        "[project-session-handlers] skipping pending-queues path sync after session reassign:",
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  const refreshed = await sessionsListAllOperation(ctx);
  const updated = refreshed.find((item) => item.id === sessionId);
  if (!updated) {
    throw new Error(`Reassigned session could not be reloaded: ${sessionId}`);
  }
  return { ok: true, session: updated };
}

export async function sessionsExportOperation(
  ctx: ProjectSessionHandlerContext,
  params: { sessionId: string; format: "json" | "markdown" | "html"; saveToDisk?: boolean }
): Promise<SessionExportResult> {
  const sessionId = typeof params?.sessionId === "string" ? params.sessionId.trim() : "";
  if (!sessionId) {
    throw new Error("sessionId is required");
  }
  const format =
    params.format === "json" ? "json" : params.format === "html" ? "html" : "markdown";
  const allSessions = await ctx.agentBridge.sessionsList({
    includeBranch: false,
    includeHub: false
  });
  const found = allSessions.find((item) => item.id === sessionId);
  if (!found) {
    throw new Error(`Session not found: ${sessionId}`);
  }

  const detail = await ctx.agentBridge.sessionsRead({ sessionPath: found.path });
  const exported = formatSessionExport(detail, format);
  if (params.saveToDisk) {
    const exportsDir = path.join(path.dirname(ctx.projectsFile), "exports");
    fs.mkdirSync(exportsDir, { recursive: true });
    const targetPath = path.join(exportsDir, exported.fileName);
    fs.writeFileSync(targetPath, exported.content, "utf8");
    exported.savedPath = targetPath;
  }
  return exported;
}

export async function sessionsCreateUnassignedOperation(
  ctx: ProjectSessionHandlerContext,
  params?: {
    permissionMode?: PermissionMode;
    executionEnv?: ExecutionEnv;
    sshHost?: string;
  }
): Promise<SessionDetailPayload> {
  fs.mkdirSync(ctx.scratchSessionsDir, { recursive: true });
  ctx.workspaceAuth.authorizeDirectoryOnly(ctx.scratchSessionsDir);
  return await ctx.agentBridge.sessionsCreate({
    cwd: ctx.scratchSessionsDir,
    permissionMode: params?.permissionMode,
    executionEnv: params?.executionEnv,
    sshHost: params?.sshHost
  });
}
