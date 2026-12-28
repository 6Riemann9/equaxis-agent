import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactSecretText } from "#protocol/secrets";
import type {
  DesktopSessionInfo, ExternalEditPolicy, ModelDescriptor, PermissionMode,
  ProjectConfigData, ProjectConfigPatch, RegisteredProjectItem,
  ReliabilityMode, RuntimeProfileId, WorktreeLocationMode
} from "../shared/protocol.js";
import { atomicWriteJsonFile } from "./desktop-extras.js";
import { importRepoModule, resolveRepoRoot } from "./paths.js";
import {
  resolveDesktopProjectConfigReadPath,
  resolveDesktopProjectConfigWritePath
} from "./settings/shared.js";
import { getDesktopWorkspaceTrustStatus } from "./workspace-trust-service.js";
import {
  applySandboxNetworkPatch,
  resolveProjectSandboxNetworkConfig
} from "./projects-sandbox-network.js";
import {
  assertResolvableProjectProvider,
  readDefaultMainModel,
  readJsonObjectSafe
} from "./project-model-guard.js";
import { isPlaceholderSessionName } from "../shared/session-naming.js";
import {
  SessionIndexStore,
  resolveCachedGitBranch,
  type IndexedSessionRecord,
  type SessionIndexBackend,
  type SessionIndexStoreOptions,
  type SessionIndexSyncResult
} from "./session-index.js";
import {
  defaultProjectsFilePath,
  defaultScratchSessionsDir,
  encodePiSessionDirName,
  getPiEncodedSessionDir,
  getPiSessionsRootDir,
  isDangerousEnvKey,
  isExistingDirectory,
  isInternalCompanionWorkspacePath,
  isInternalWorktreePath,
  isRootFilesystemPath,
  makeProjectId,
  normalizePathForCompare,
  resolveRealOrResolved,
  sanitizeExternalEditRoots,
  sanitizeProjectEnvEntries,
  type StoredProjectRecord
} from "./projects-service/paths-and-env.js";
import {
  assertValidSessionFilePath,
  deleteSessionFileSafe,
  formatSessionExport,
  reassignSessionFileSafe
} from "./projects-service/session-files.js";
import {
  buildGlobalSessionEntries,
  indexedSessionToDesktopInfo,
  listGlobalSessionsFromIndex,
  queryIndexedGlobalSessions
} from "./projects-service/session-index-queries.js";

export {
  SessionIndexStore,
  assertValidSessionFilePath,
  buildGlobalSessionEntries,
  defaultProjectsFilePath,
  defaultScratchSessionsDir,
  deleteSessionFileSafe,
  encodePiSessionDirName,
  formatSessionExport,
  getPiEncodedSessionDir,
  getPiSessionsRootDir,
  indexedSessionToDesktopInfo,
  isDangerousEnvKey,
  isExistingDirectory,
  isInternalCompanionWorkspacePath,
  isInternalWorktreePath,
  isPlaceholderSessionName,
  isRootFilesystemPath,
  listGlobalSessionsFromIndex,
  makeProjectId,
  normalizePathForCompare,
  queryIndexedGlobalSessions,
  reassignSessionFileSafe,
  resolveCachedGitBranch,
  resolveRealOrResolved,
  sanitizeProjectEnvEntries,
  type IndexedSessionRecord,
  type SessionIndexBackend,
  type SessionIndexStoreOptions,
  type SessionIndexSyncResult,
  type StoredProjectRecord
};

interface ProjectRegistryDoc {
  version: 1;
  projects: StoredProjectRecord[];
}

export interface ProjectRuntimeOverrides {
  instructions: string;
  env: Record<string, string>;
  envSignature: string;
}

interface EquaxisConfigModule {
  DEFAULT_EQUAXIS_CONFIG: Record<string, any>;
  loadEquaxisConfigLayers: (
    cwd: string,
    options?: Record<string, unknown>
  ) => {
    defaults: Record<string, any>;
    bundled: Record<string, any>;
    global: Record<string, any>;
    project: Record<string, any>;
    effective: Record<string, any>;
    projectTrusted?: boolean;
  };
  mergeConfig: (base: Record<string, any>, override: Record<string, any>) => Record<string, any>;
  migrateEquaxisConfig: (raw: Record<string, any>) => Record<string, any>;
  validateEquaxisConfig: (config: unknown, configPath?: string) => void;
}

const MAX_REGISTERED_PROJECTS = 40;

const VALID_PERMISSION_MODES = new Set<PermissionMode>(["default", "acceptEdits", "plan", "auto", "dontAsk", "bypass", "zen"]);
const VALID_RUNTIME_PROFILES = new Set<RuntimeProfileId>(["raw", "minimal", "full"]);
const VALID_RELIABILITY_MODES = new Set<ReliabilityMode>(["enforce", "audit", "off"]);
const VALID_EXTERNAL_EDIT_POLICIES = new Set<ExternalEditPolicy>(["prompt", "auto", "deny"]);
const VALID_WORKTREE_LOCATIONS = new Set<WorktreeLocationMode>(["project-local", "global-root"]);

function sortProjects(items: StoredProjectRecord[]): StoredProjectRecord[] {
  return [...items].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (b.lastOpenedAt !== a.lastOpenedAt) return b.lastOpenedAt - a.lastOpenedAt;
    return a.name.localeCompare(b.name);
  });
}

function enforceProjectCap(items: StoredProjectRecord[]): StoredProjectRecord[] {
  const sorted = sortProjects(items);
  if (sorted.length <= MAX_REGISTERED_PROJECTS) return sorted;
  const pinned = sorted.filter((p) => p.pinned);
  const unpinned = sorted.filter((p) => !p.pinned);
  const keepUnpinned = Math.max(0, MAX_REGISTERED_PROJECTS - pinned.length);
  return sortProjects([...pinned, ...unpinned.slice(0, keepUnpinned)]);
}

/**
 * 读取持久化的项目注册表，并自动去重与规范化路径。
 */
export function readProjectRegistry(
  projectsFile: string = defaultProjectsFilePath(),
  options?: { throwOnIoError?: boolean }
): StoredProjectRecord[] {
  const parsed = readJsonObjectSafe(projectsFile, options);
  if (parsed.error) {
    console.warn(
      `[Equaxis Projects] unreadable or corrupt project registry at ${projectsFile}: ${redactSecretText(parsed.error, { mode: "full" })}`
    );
    return [];
  }
  if (!parsed.exists) return [];
  const rawList = Array.isArray(parsed.data.projects) ? parsed.data.projects : [];
  const byKey = new Map<string, StoredProjectRecord>();
  const now = Date.now();

  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const rawPath = typeof rec.path === "string" ? rec.path.trim() : "";
    if (!rawPath) continue;
    const resolved = path.resolve(rawPath);
    if (
      isRootFilesystemPath(resolved) ||
      isInternalWorktreePath(resolved) ||
      isInternalCompanionWorkspacePath(resolved)
    ) {
      continue;
    }
    const key = normalizePathForCompare(resolved);
    const defaultName = path.basename(resolved) || resolved;
    const name =
      typeof rec.name === "string" && rec.name.trim()
        ? rec.name.trim().slice(0, 80)
        : defaultName;
    const pinned = Boolean(rec.pinned);
    const addedAt =
      typeof rec.addedAt === "number" && Number.isFinite(rec.addedAt) ? rec.addedAt : now;
    const lastOpenedAt =
      typeof rec.lastOpenedAt === "number" && Number.isFinite(rec.lastOpenedAt)
        ? rec.lastOpenedAt
        : addedAt;

    const prev = byKey.get(key);
    if (!prev || lastOpenedAt > prev.lastOpenedAt) {
      byKey.set(key, {
        id:
          typeof rec.id === "string" && rec.id.trim()
            ? rec.id.trim()
            : makeProjectId(resolved),
        name,
        path: resolved,
        pinned: prev ? prev.pinned || pinned : pinned,
        addedAt: prev ? Math.min(prev.addedAt, addedAt) : addedAt,
        lastOpenedAt
      });
    }
  }

  return sortProjects([...byKey.values()]);
}

export function writeProjectRegistry(
  projects: StoredProjectRecord[],
  projectsFile: string = defaultProjectsFilePath()
): void {
  const doc: ProjectRegistryDoc = {
    version: 1,
    projects: enforceProjectCap(projects)
  };
  atomicWriteJsonFile(projectsFile, doc);
}

/** Opening an old session must never enroll its directory as a project.
 * Only a missing registry on first launch may be seeded automatically.
 * A valid empty registry is the user's choice to show no projects.
 */
export function touchRegisteredProject(
  projectPath: string,
  projectsFile: string,
  initialWorkspace = false
): boolean {
  if (initialWorkspace && !fs.existsSync(projectsFile)) {
    upsertProjectInRegistry({ projectPath, projectsFile });
    return true;
  }
  const projects = readProjectRegistry(projectsFile, { throwOnIoError: true });
  const key = normalizePathForCompare(projectPath);
  const existing = projects.find(item => normalizePathForCompare(item.path) === key);
  if (!existing) return false;
  existing.lastOpenedAt = Date.now();
  writeProjectRegistry(projects, projectsFile);
  return true;
}

/**
 * 注册或更新已打开/手动添加的项目目录。
 */
export function upsertProjectInRegistry(params: {
  projectPath: string;
  name?: string;
  pinned?: boolean;
  touchLastOpened?: boolean;
  requireExistingDir?: boolean;
  projectsFile?: string;
}): { record: StoredProjectRecord; projects: StoredProjectRecord[] } {
  const projectsFile = params.projectsFile ?? defaultProjectsFilePath();
  const resolved = path.resolve(params.projectPath);
  if (isRootFilesystemPath(resolved)) {
    throw new Error("Filesystem root directory cannot be registered as a project");
  }
  if (params.requireExistingDir !== false && !isExistingDirectory(resolved)) {
    throw new Error(`Project directory does not exist: ${resolved}`);
  }

  const key = normalizePathForCompare(resolved);
  const current = readProjectRegistry(projectsFile, { throwOnIoError: true });
  const now = Date.now();
  const existingIdx = current.findIndex(
    (entry) => normalizePathForCompare(entry.path) === key
  );

  const fallbackName = path.basename(resolved) || resolved;
  const trimmedName = params.name?.trim().slice(0, 80);

  let record: StoredProjectRecord;
  if (existingIdx !== -1) {
    const existing = current[existingIdx];
    record = {
      ...existing,
      path: resolved,
      name: trimmedName || existing.name,
      pinned: params.pinned !== undefined ? params.pinned : existing.pinned,
      lastOpenedAt: params.touchLastOpened !== false ? now : existing.lastOpenedAt
    };
    current[existingIdx] = record;
  } else {
    record = {
      id: makeProjectId(resolved),
      name: trimmedName || fallbackName,
      path: resolved,
      pinned: Boolean(params.pinned),
      addedAt: now,
      lastOpenedAt: now
    };
    current.push(record);
  }

  const next = enforceProjectCap(current);
  writeProjectRegistry(next, projectsFile);
  return { record, projects: next };
}

export function updateProjectInRegistry(params: {
  projectPath: string;
  name?: string;
  pinned?: boolean;
  projectsFile?: string;
}): StoredProjectRecord[] {
  const projectsFile = params.projectsFile ?? defaultProjectsFilePath();
  const resolved = path.resolve(params.projectPath);
  const key = normalizePathForCompare(resolved);
  const current = readProjectRegistry(projectsFile, { throwOnIoError: true });
  const idx = current.findIndex((item) => normalizePathForCompare(item.path) === key);
  if (idx === -1) {
    throw new Error(`Project is not registered: ${resolved}`);
  }

  const target = current[idx];
  const nextName =
    params.name !== undefined
      ? params.name.trim().slice(0, 80) || path.basename(target.path) || target.path
      : target.name;

  current[idx] = {
    ...target,
    name: nextName,
    pinned: params.pinned !== undefined ? params.pinned : target.pinned
  };

  const next = sortProjects(current);
  writeProjectRegistry(next, projectsFile);
  return next;
}

/**
 * 批量或按缺失状态从持久化注册表中移除项目（单次原子写入）。
 */
export function removeProjectsFromRegistry(
  params: {
    projectPath?: string;
    projectPaths?: string[];
    pruneMissing?: boolean;
  },
  projectsFile: string = defaultProjectsFilePath()
): { removedPaths: string[]; projects: StoredProjectRecord[] } {
  const current = readProjectRegistry(projectsFile, { throwOnIoError: true });
  const keysToRemove = new Set<string>();
  if (typeof params.projectPath === "string" && params.projectPath.trim()) {
    keysToRemove.add(normalizePathForCompare(path.resolve(params.projectPath)));
  }
  if (Array.isArray(params.projectPaths)) {
    for (const raw of params.projectPaths) {
      if (typeof raw === "string" && raw.trim()) {
        keysToRemove.add(normalizePathForCompare(path.resolve(raw)));
      }
    }
  }
  const pruneMissing = Boolean(params.pruneMissing);
  const removedPaths: string[] = [];
  const next: StoredProjectRecord[] = [];
  for (const item of current) {
    const itemKey = normalizePathForCompare(item.path);
    const shouldRemove =
      keysToRemove.has(itemKey) || (pruneMissing && !isExistingDirectory(item.path));
    if (shouldRemove) {
      removedPaths.push(item.path);
    } else {
      next.push(item);
    }
  }

  if (removedPaths.length > 0) {
    writeProjectRegistry(next, projectsFile);
  }
  return { removedPaths, projects: sortProjects(next) };
}

/**
 * 结合实时会话列表与磁盘配置文件状态，生成带状态徽标的 UI 项目列表。
 */
export function enrichRegisteredProjects(
  records: StoredProjectRecord[],
  sessions: DesktopSessionInfo[]
): RegisteredProjectItem[] {
  const countByPath = new Map<string, number>();
  for (const session of sessions) {
    if (!session.cwd) continue;
    const key = normalizePathForCompare(session.cwd);
    countByPath.set(key, (countByPath.get(key) ?? 0) + 1);
  }

  return sortProjects(records).map((rec) => {
    const exists = isExistingDirectory(rec.path);
    const hasEquaxisConfig =
      exists &&
      (fs.existsSync(path.join(rec.path, ".equaxis", "equaxis.json")) ||
        fs.existsSync(path.join(rec.path, ".pi", "equaxis.json")));
    const hasPiSettings =
      exists &&
      (fs.existsSync(path.join(rec.path, ".equaxis", "settings.json")) ||
        fs.existsSync(path.join(rec.path, ".pi", "settings.json")));
    const resolvedCanonical = exists ? resolveRealOrResolved(rec.path) : undefined;
    const canonicalPath = resolvedCanonical && normalizePathForCompare(resolvedCanonical) !== normalizePathForCompare(rec.path) ? resolvedCanonical : undefined;
    const sessionCount = (countByPath.get(normalizePathForCompare(rec.path)) ?? 0) + (canonicalPath ? countByPath.get(normalizePathForCompare(canonicalPath)) ?? 0 : 0);

    return {
      ...rec,
      ...(canonicalPath ? { canonicalPath } : {}),
      exists,
      hasEquaxisConfig,
      hasPiSettings,
      sessionCount
    };
  });
}

function readRawProjectConfigData(projectPath: string): {
  resolved: string;
  exists: boolean;
  equaxisConfigPath: string;
  piSettingsPath: string;
  equaxisReadRel: string;
  piSettingsReadRel: string;
  equaxisFile: { exists: boolean; data: Record<string, any>; error?: string };
  piSettingsFile: { exists: boolean; data: Record<string, any>; error?: string };
} {
  const resolved = path.resolve(projectPath);
  const exists = isExistingDirectory(resolved);
  const equaxisReadPath = resolveDesktopProjectConfigReadPath(resolved, "equaxis.json");
  const piSettingsReadPath = resolveDesktopProjectConfigReadPath(resolved, "settings.json");
  const equaxisConfigPath = resolveDesktopProjectConfigWritePath(resolved, "equaxis.json");
  const piSettingsPath = resolveDesktopProjectConfigWritePath(resolved, "settings.json");
  return {
    resolved,
    exists,
    equaxisConfigPath,
    piSettingsPath,
    equaxisReadRel: path.relative(resolved, equaxisReadPath).replace(/\\/g, "/"),
    piSettingsReadRel: path.relative(resolved, piSettingsReadPath).replace(/\\/g, "/"),
    equaxisFile: readJsonObjectSafe(equaxisReadPath),
    piSettingsFile: readJsonObjectSafe(piSettingsReadPath)
  };
}

/**
 * 读取单个项目的 `.pi/equaxis.json` 与 `.pi/settings.json` 配置（带核心 schema 校验状态）。
 */
export async function getProjectConfig(params: {
  projectPath: string;
  repoRoot?: string;
  availableModels: ModelDescriptor[];
}): Promise<ProjectConfigData> {
  const repoRoot = params.repoRoot ?? resolveRepoRoot(import.meta.url);
  const files = readRawProjectConfigData(params.projectPath);
  const rawEquaxis = files.equaxisFile.data;
  const rawDesktop =
    rawEquaxis.desktop && typeof rawEquaxis.desktop === "object"
      ? (rawEquaxis.desktop as Record<string, any>)
      : {};

  let effective: Record<string, any> | null = null;
  let projectTrusted = false;
  let validationError = files.equaxisFile.error ?? files.piSettingsFile.error;

  if (files.exists && !validationError) {
    try {
      const mod = await importRepoModule<EquaxisConfigModule>("src/equaxis-config.mjs", repoRoot);
      const layers = mod.loadEquaxisConfigLayers(files.resolved);
      effective = layers.effective;
      projectTrusted = Boolean(layers.projectTrusted);
    } catch (err) {
      validationError = err instanceof Error ? err.message : String(err);
    }
  }

  const runtimeProfileRaw =
    rawEquaxis.runtime?.profile ?? effective?.runtime?.profile ?? "full";
  const runtimeProfile: RuntimeProfileId = VALID_RUNTIME_PROFILES.has(runtimeProfileRaw)
    ? runtimeProfileRaw
    : "full";

  const reliabilityModeRaw =
    rawEquaxis.reliability?.mode ?? effective?.reliability?.mode ?? "enforce";
  const reliabilityMode: ReliabilityMode = VALID_RELIABILITY_MODES.has(reliabilityModeRaw)
    ? reliabilityModeRaw
    : "enforce";

  const rawApproval = rawEquaxis.reliability?.approval && typeof rawEquaxis.reliability.approval === "object" ? rawEquaxis.reliability.approval : {};
  const effApproval = effective?.reliability?.approval && typeof effective.reliability.approval === "object" ? effective.reliability.approval : {};
  const extPolicyRaw = rawApproval.externalEditPolicy ?? effApproval.externalEditPolicy ?? "prompt";
  const externalEditPolicy: ExternalEditPolicy = VALID_EXTERNAL_EDIT_POLICIES.has(extPolicyRaw) ? extPolicyRaw : "prompt";
  const externalEditRoots = sanitizeExternalEditRoots(rawApproval.externalEditRoots ?? effApproval.externalEditRoots ?? [], false);

  const worktreeEnabled =
    typeof rawEquaxis.subagents?.isolation?.worktree === "boolean"
      ? rawEquaxis.subagents.isolation.worktree
      : typeof effective?.subagents?.isolation?.worktree === "boolean"
        ? effective.subagents.isolation.worktree
        : true;

  const worktreeLocationRaw = rawDesktop.worktreeLocation ?? "project-local";
  const worktreeLocation: WorktreeLocationMode = VALID_WORKTREE_LOCATIONS.has(
    worktreeLocationRaw
  )
    ? worktreeLocationRaw
    : "project-local";

  const permRaw = rawDesktop.defaultPermissionMode ?? "";
  const defaultPermissionMode: PermissionMode | "" =
    typeof permRaw === "string" && VALID_PERMISSION_MODES.has(permRaw as PermissionMode)
      ? (permRaw as PermissionMode)
      : "";

  const instructions =
    typeof rawDesktop.instructions === "string" ? rawDesktop.instructions : "";
  const { entries: env } = sanitizeProjectEnvEntries(rawDesktop.env, false);

  const defaultProvider =
    typeof files.piSettingsFile.data.defaultProvider === "string"
      ? files.piSettingsFile.data.defaultProvider.trim()
      : "";
  const defaultModel =
    typeof files.piSettingsFile.data.defaultModel === "string"
      ? files.piSettingsFile.data.defaultModel.trim()
      : "";
  const hasExplicitProjectModel = Boolean(defaultProvider && defaultModel);
  const inheritedDefault = hasExplicitProjectModel ? null : readDefaultMainModel(files.resolved);
  const effectiveDefaultProvider = hasExplicitProjectModel
    ? defaultProvider
    : inheritedDefault?.provider ?? "";
  const effectiveDefaultModel = hasExplicitProjectModel
    ? defaultModel
    : inheritedDefault?.id ?? "";
  const effectiveDefaultSource: "project" | "global" | "none" = hasExplicitProjectModel
    ? "project"
    : effectiveDefaultProvider && effectiveDefaultModel
      ? "global"
      : "none";

  const sandboxNet = resolveProjectSandboxNetworkConfig({
    rawEquaxis,
    effective,
    projectTrusted
  });

  return {
    projectPath: files.resolved,
    exists: files.exists,
    equaxisConfigPath: files.equaxisConfigPath,
    piSettingsPath: files.piSettingsPath,
    hasEquaxisConfig: files.equaxisFile.exists,
    hasPiSettings: files.piSettingsFile.exists,
    instructions,
    defaultProvider,
    defaultModel,
    effectiveDefaultProvider,
    effectiveDefaultModel,
    effectiveDefaultSource,
    defaultPermissionMode,
    runtimeProfile,
    reliabilityMode,
    externalEditPolicy,
    externalEditRoots,
    ...sandboxNet,
    worktreeEnabled,
    worktreeLocation,
    env,
    availableModels: params.availableModels,
    ...(validationError ? { validationError } : {})
  };
}

function isPlainEmptyObject(value: unknown): boolean {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value as Record<string, unknown>).length === 0
  );
}

/**
 * 保存项目覆盖配置，并在落盘前经过 `src/equaxis-config.mjs` 的 `validateEquaxisConfig` 校验。
 */
export async function updateProjectConfig(params: {
  projectPath: string;
  patch: ProjectConfigPatch;
  repoRoot?: string;
  availableModels: ModelDescriptor[];
}): Promise<ProjectConfigData> {
  const repoRoot = params.repoRoot ?? resolveRepoRoot(import.meta.url);
  const files = readRawProjectConfigData(params.projectPath);
  if (!files.exists || isRootFilesystemPath(files.resolved)) {
    throw new Error(`Invalid or missing project directory: ${files.resolved}`);
  }
  if (files.equaxisFile.error) {
    throw new Error(`Cannot patch invalid ${files.equaxisReadRel}: ${files.equaxisFile.error}`);
  }

  const { patch } = params;
  const candidate = structuredClone(files.equaxisFile.data);
  let equaxisTouched = false;

  const ensureDesktopObj = (): Record<string, any> => {
    if (!candidate.desktop || typeof candidate.desktop !== "object" || Array.isArray(candidate.desktop)) {
      candidate.desktop = {};
    }
    return candidate.desktop as Record<string, any>;
  };

  if (patch.instructions !== undefined) {
    equaxisTouched = true;
    const desktopObj = ensureDesktopObj();
    const cleaned = patch.instructions.replace(/\r\n/g, "\n").trim();
    if (cleaned) {
      desktopObj.instructions = cleaned;
    } else {
      delete desktopObj.instructions;
    }
  }

  if (patch.defaultPermissionMode !== undefined) {
    equaxisTouched = true;
    const desktopObj = ensureDesktopObj();
    if (patch.defaultPermissionMode === "") {
      delete desktopObj.defaultPermissionMode;
    } else if (patch.defaultPermissionMode !== "zen" && VALID_PERMISSION_MODES.has(patch.defaultPermissionMode)) {
      desktopObj.defaultPermissionMode = patch.defaultPermissionMode;
    } else {
      throw new Error(`Invalid defaultPermissionMode: "${String(patch.defaultPermissionMode)}"`);
    }
  }

  if (patch.worktreeLocation !== undefined) {
    equaxisTouched = true;
    if (!VALID_WORKTREE_LOCATIONS.has(patch.worktreeLocation)) {
      throw new Error(`Invalid worktreeLocation: "${String(patch.worktreeLocation)}"`);
    }
    ensureDesktopObj().worktreeLocation = patch.worktreeLocation;
  }

  if (patch.env !== undefined) {
    equaxisTouched = true;
    const { entries, map } = sanitizeProjectEnvEntries(patch.env, true);
    const desktopObj = ensureDesktopObj();
    if (entries.length > 0) {
      desktopObj.env = map;
    } else {
      delete desktopObj.env;
    }
  }

  if (candidate.desktop && isPlainEmptyObject(candidate.desktop)) {
    delete candidate.desktop;
  }

  if (patch.runtimeProfile !== undefined) {
    equaxisTouched = true;
    if (!VALID_RUNTIME_PROFILES.has(patch.runtimeProfile)) {
      throw new Error(`Invalid runtimeProfile: "${String(patch.runtimeProfile)}"`);
    }
    candidate.runtime = {
      ...(candidate.runtime && typeof candidate.runtime === "object" ? candidate.runtime : {}),
      profile: patch.runtimeProfile
    };
  }

  if (patch.reliabilityMode !== undefined) {
    equaxisTouched = true;
    if (!VALID_RELIABILITY_MODES.has(patch.reliabilityMode)) {
      throw new Error(`Invalid reliabilityMode: "${String(patch.reliabilityMode)}"`);
    }
    candidate.reliability = {
      ...(candidate.reliability && typeof candidate.reliability === "object" ? candidate.reliability : {}),
      mode: patch.reliabilityMode
    };
  }

  if (patch.externalEditPolicy !== undefined || patch.externalEditRoots !== undefined) {
    equaxisTouched = true;
    const relObj = candidate.reliability && typeof candidate.reliability === "object" ? { ...candidate.reliability } : {};
    const appObj = relObj.approval && typeof relObj.approval === "object" ? { ...relObj.approval } : {};
    if (patch.externalEditPolicy !== undefined) {
      if (!VALID_EXTERNAL_EDIT_POLICIES.has(patch.externalEditPolicy)) {
        throw new Error(`Invalid externalEditPolicy: "${String(patch.externalEditPolicy)}"`);
      }
      appObj.externalEditPolicy = patch.externalEditPolicy;
    }
    if (patch.externalEditRoots !== undefined) {
      appObj.externalEditRoots = sanitizeExternalEditRoots(patch.externalEditRoots, true);
    }
    if (appObj.externalEditPolicy === "auto" && Array.isArray(appObj.externalEditRoots) && appObj.externalEditRoots.length === 0) {
      throw new Error("externalEditRoots must not be empty when externalEditPolicy is auto");
    }
    relObj.approval = appObj;
    candidate.reliability = relObj;
  }

  if (patch.worktreeEnabled !== undefined) {
    equaxisTouched = true;
    const subagentsObj =
      candidate.subagents && typeof candidate.subagents === "object"
        ? { ...candidate.subagents }
        : {};
    const isolationObj =
      subagentsObj.isolation && typeof subagentsObj.isolation === "object"
        ? { ...subagentsObj.isolation }
        : {};
    isolationObj.worktree = Boolean(patch.worktreeEnabled);
    subagentsObj.isolation = isolationObj;
    candidate.subagents = subagentsObj;
  }

  if (applySandboxNetworkPatch(candidate, patch)) {
    equaxisTouched = true;
  }

  const hasPiModelPatch = patch.defaultProvider !== undefined || patch.defaultModel !== undefined;
  let nextPiSettings: Record<string, any> | null = null;
  if (hasPiModelPatch) {
    if (files.piSettingsFile.error) {
      throw new Error(`Cannot patch invalid ${files.piSettingsReadRel}: ${files.piSettingsFile.error}`);
    }
    nextPiSettings = structuredClone(files.piSettingsFile.data);
    const nextProvider = patch.defaultProvider !== undefined
      ? patch.defaultProvider.trim()
      : (typeof nextPiSettings.defaultProvider === "string"
        ? nextPiSettings.defaultProvider.trim()
        : "");
    const nextModel = patch.defaultModel !== undefined
      ? patch.defaultModel.trim()
      : (typeof nextPiSettings.defaultModel === "string"
        ? nextPiSettings.defaultModel.trim()
        : "");

    if (nextProvider && nextModel) {
      // 在落盘任何配置文件前先验证服务商可解析，防止部分写入或污染项目 .pi/settings.json
      await assertResolvableProjectProvider({
        provider: nextProvider,
        availableModels: params.availableModels,
        repoRoot
      });
      nextPiSettings.defaultProvider = nextProvider;
      nextPiSettings.defaultModel = nextModel;
    } else {
      delete nextPiSettings.defaultProvider;
      delete nextPiSettings.defaultModel;
    }
  }

  if (equaxisTouched) {
    const mod = await importRepoModule<EquaxisConfigModule>("src/equaxis-config.mjs", repoRoot);
    const layers = mod.loadEquaxisConfigLayers(path.join(os.tmpdir(), "__equaxis_validate_base__"));
    let base = mod.DEFAULT_EQUAXIS_CONFIG;
    base = mod.mergeConfig(base, mod.migrateEquaxisConfig(layers.bundled ?? {}));
    base = mod.mergeConfig(base, mod.migrateEquaxisConfig(layers.global ?? {}));
    const mergedCandidate = mod.mergeConfig(base, mod.migrateEquaxisConfig(candidate));
    mod.validateEquaxisConfig(mergedCandidate, files.equaxisConfigPath);
    atomicWriteJsonFile(files.equaxisConfigPath, candidate);
  }

  if (nextPiSettings !== null) {
    atomicWriteJsonFile(files.piSettingsPath, nextPiSettings);
  }

  return await getProjectConfig({ projectPath: files.resolved, repoRoot, availableModels: params.availableModels });
}

/**
 * 同步读取项目运行时覆盖（系统指令与安全过滤后的环境变量），供 AgentBridge 在每次发消息前注入。
 */
export function readProjectRuntimeOverrides(
  cwd: string,
  options: { settingsFile?: string; trustFile?: string } = {}
): ProjectRuntimeOverrides {
  if (!cwd || !getDesktopWorkspaceTrustStatus(cwd, options).trusted) {
    return { instructions: "", env: {}, envSignature: "" };
  }
  const equaxisPath = resolveDesktopProjectConfigReadPath(cwd, "equaxis.json");
  const parsed = readJsonObjectSafe(equaxisPath);
  if (!parsed.exists || parsed.error) {
    return { instructions: "", env: {}, envSignature: "" };
  }
  const desktop =
    parsed.data.desktop && typeof parsed.data.desktop === "object"
      ? (parsed.data.desktop as Record<string, any>)
      : {};
  const instructions =
    typeof desktop.instructions === "string" ? desktop.instructions.trim() : "";
  const { entries, map } = sanitizeProjectEnvEntries(desktop.env, false);
  const envSignature =
    entries.length === 0
      ? ""
      : entries
          .map((item) => `${item.key}=${item.value}`)
          .sort()
          .join("\n");

  return { instructions, env: map, envSignature };
}

/**
 * 利用 SessionIndexStore 统计项目会话数并富化已注册项目列表。
 */
export function enrichRegisteredProjectsFromIndex(
  records: StoredProjectRecord[],
  sessionIndex: SessionIndexStore,
  options?: { sync?: boolean; sessionsRootDir?: string; piAgentHomeDir?: string }
): RegisteredProjectItem[] {
  if (options?.sync !== false) {
    sessionIndex.syncAllSessions({ sessionsRootDir: options?.sessionsRootDir, piAgentHomeDir: options?.piAgentHomeDir });
  }
  const sessions = sessionIndex.listIndexedSessions().map((rec) => indexedSessionToDesktopInfo(rec));
  return enrichRegisteredProjects(records, sessions);
}
