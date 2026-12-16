import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  DesktopSessionInfo, ExternalEditPolicy, GlobalSessionEntry, ModelDescriptor, PermissionMode,
  ProjectConfigData, ProjectConfigPatch, ProjectEnvEntry, RegisteredProjectItem,
  ReliabilityMode, RuntimeProfileId, SessionDetailPayload, SessionExportResult,
  SessionMetaOverride, WorktreeLocationMode
} from "../shared/protocol.js";
import { deriveSessionTitleFromMessage, isPlaceholderSessionName, stripEquaxisControlBlocks } from "../shared/session-naming.js";
import { atomicWriteJsonFile } from "./desktop-extras.js";
import { importRepoModule, resolveRepoRoot } from "./paths.js";
import {
  defaultEquaxisHomeDir,
  resolveDesktopProjectConfigReadPath,
  resolveDesktopProjectConfigWritePath,
  resolvePiAgentDir
} from "./settings/shared.js";
import { isInsideAuthorizedSessionsRoot } from "./agent-bridge/session-helpers.js";
import { formatSessionExportDocument } from "./session-export-html.js";
import {
  applySandboxNetworkPatch,
  resolveProjectSandboxNetworkConfig
} from "./projects-sandbox-network.js";
import {
  assertResolvableProjectProvider,
  readDefaultMainModel,
  readJsonObjectSafe
} from "./project-model-guard.js";
import {
  SessionIndexStore,
  normalizeIndexPathKey,
  resolveCachedGitBranch,
  type IndexedSessionRecord,
  type SessionIndexBackend,
  type SessionIndexStoreOptions,
  type SessionIndexSyncResult
} from "./session-index.js";

export {
  SessionIndexStore,
  isPlaceholderSessionName,
  resolveCachedGitBranch,
  type IndexedSessionRecord,
  type SessionIndexBackend,
  type SessionIndexStoreOptions,
  type SessionIndexSyncResult
};

export interface StoredProjectRecord {
  id: string;
  name: string;
  path: string;
  pinned: boolean;
  lastOpenedAt: number;
  addedAt: number;
}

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
const MAX_PROJECT_ENV_VARS = 64;
const MAX_ENV_VALUE_LENGTH = 16_384;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

const VALID_PERMISSION_MODES = new Set<PermissionMode>(["default", "acceptEdits", "plan", "auto", "dontAsk", "bypass", "zen"]);
const VALID_RUNTIME_PROFILES = new Set<RuntimeProfileId>(["raw", "minimal", "full"]);
const VALID_RELIABILITY_MODES = new Set<ReliabilityMode>(["enforce", "audit", "off"]);
const VALID_EXTERNAL_EDIT_POLICIES = new Set<ExternalEditPolicy>(["prompt", "auto", "deny"]);
const VALID_WORKTREE_LOCATIONS = new Set<WorktreeLocationMode>(["project-local", "global-root"]);

function isPortableExternalRoot(value: string): boolean {
  return value === "<workspace>" || path.isAbsolute(value) || /^([A-Za-z]:[\\/]|[\\/]{2})/.test(value);
}

function sanitizeExternalEditRoots(raw: unknown, strict: boolean): string[] {
  if (!Array.isArray(raw)) {
    if (strict) throw new Error("reliability.approval.externalEditRoots must be an array of strings");
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || item.includes("\0")) {
      if (strict) throw new Error("externalEditRoots contains an invalid path entry");
      continue;
    }
    const trimmed = item.trim();
    if (!trimmed) {
      if (strict) throw new Error("externalEditRoots cannot contain empty paths");
      continue;
    }
    if (!isPortableExternalRoot(trimmed)) {
      if (strict) throw new Error(`External edit root must be an absolute path: "${trimmed}"`);
      continue;
    }
    const key = trimmed === "<workspace>" ? "<workspace>" : normalizePathForCompare(trimmed);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(trimmed);
    }
  }
  return out;
}

const DANGEROUS_ENV_KEYS = new Set<string>([
  "PATH", "PATHEXT", "NODE_OPTIONS", "LD_PRELOAD", "LD_LIBRARY_PATH", "ELECTRON_RUN_AS_NODE",
  "COMSPEC", "SHELL", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PI_CODING_AGENT_DIR",
  "TEMP", "TMP", "TMPDIR"
]);

const DANGEROUS_ENV_PREFIXES = ["DYLD_", "EQUAXIS_", "LD_"] as const;

export function defaultProjectsFilePath(): string {
  return path.join(defaultEquaxisHomeDir(), "desktop-projects.json");
}

export function defaultScratchSessionsDir(): string {
  return path.join(defaultEquaxisHomeDir(), "scratch-sessions");
}

export function normalizePathForCompare(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const root = path.parse(resolved).root;
  const trimmed =
    resolved.length > root.length ? resolved.replace(/[\\/]+$/, "") : resolved;
  return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

const INTERNAL_WORKTREE_PATH_RE =
  /(?:^|\/)(?:\.pi\/runtime\/worktrees|\.equaxis\/runtime\/worktrees|\.equaxis\/projects\/[^/]+\/runtime\/worktrees|\.worktrees|\.equaxis\/worktrees)(?:\/|$)/;

const INTERNAL_COMPANION_WORKSPACE_PATH_RE =
  /(?:^|\/)(?:\.pi\/companion\/workspaces|\.equaxis\/companion\/workspaces|\.equaxis\/projects\/[^/]+\/companion\/workspaces)(?:\/|$)/;

function normalizeSlashPathLower(targetPath: string): string {
  if (typeof targetPath !== "string") return "";
  return targetPath.trim().replace(/\\/g, "/").toLowerCase();
}

/**
 * 判断路径是否位于内部 Worktree 隔离目录（不得注册为侧边栏顶层项目）。
 */
export function isInternalWorktreePath(targetPath: string): boolean {
  const raw = typeof targetPath === "string" ? targetPath.trim() : "";
  if (!raw || raw.includes("\0")) return false;
  // 先消解 `..` 等相对路径穿越，防止以 worktree 目录前缀伪装外部或普通项目路径
  const resolved = path.resolve(raw);
  const normalized = normalizeSlashPathLower(resolved);
  return Boolean(normalized && INTERNAL_WORKTREE_PATH_RE.test(normalized));
}

/**
 * 判断路径是否位于项目内部 Companion 队友工作区（不得注册为侧边栏顶层项目）。
 */
export function isInternalCompanionWorkspacePath(targetPath: string): boolean {
  const normalized = normalizeSlashPathLower(targetPath);
  return Boolean(normalized && INTERNAL_COMPANION_WORKSPACE_PATH_RE.test(normalized));
}

export function isRootFilesystemPath(targetPath: string): boolean {
  const resolved = path.resolve(targetPath);
  const parsed = path.parse(resolved);
  return normalizePathForCompare(resolved) === normalizePathForCompare(parsed.root);
}

export function isExistingDirectory(targetPath: string): boolean {
  try {
    return fs.statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

export function resolveRealOrResolved(targetPath: string): string {
  try {
    return fs.realpathSync.native(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

export function isSameOrInsidePathNormalized(
  rootDir: string,
  candidatePath: string
): boolean {
  const normRoot = normalizePathForCompare(resolveRealOrResolved(rootDir));
  const normCandidate = normalizePathForCompare(resolveRealOrResolved(candidatePath));
  const rel = path.relative(normRoot, normCandidate);
  if (rel === "") return true;
  return !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function getPiSessionsRootDir(piUserHomeDir?: string): string {
  return resolveRealOrResolved(path.join(resolvePiAgentDir(piUserHomeDir), "sessions"));
}

export function encodePiSessionDirName(cwd: string): string {
  const resolved = path.resolve(cwd);
  return `--${resolved.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

export function getPiEncodedSessionDir(
  cwd: string,
  piAgentHomeDir?: string
): string {
  return path.join(getPiSessionsRootDir(piAgentHomeDir), encodePiSessionDirName(cwd));
}

export function makeProjectId(projectPath: string): string {
  return crypto
    .createHash("sha256")
    .update(normalizePathForCompare(projectPath))
    .digest("hex")
    .slice(0, 12);
}

export function isDangerousEnvKey(key: string): boolean {
  const upper = key.trim().toUpperCase();
  if (!upper) return false;
  if (DANGEROUS_ENV_KEYS.has(upper)) return true;
  return DANGEROUS_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

/**
 * 校验并清洗项目级环境变量，阻止覆盖宿主控制与注入型环境变量。
 */
export function sanitizeProjectEnvEntries(
  raw: unknown,
  strict: boolean
): { entries: ProjectEnvEntry[]; map: Record<string, string> } {
  const list: Array<{ key: unknown; value: unknown }> = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        list.push({ key: rec.key, value: rec.value });
      }
    }
  } else if (raw && typeof raw === "object") {
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      list.push({ key, value });
    }
  }

  const deduped = new Map<string, string>();
  for (const item of list) {
    const key = typeof item.key === "string" ? item.key.trim() : "";
    if (!key) {
      if (strict && typeof item.value === "string" && item.value.trim()) {
        throw new Error("Environment variable name cannot be empty");
      }
      continue;
    }
    if (!ENV_KEY_RE.test(key)) {
      if (strict) {
        throw new Error(`Invalid environment variable name "${key}"`);
      }
      continue;
    }
    if (isDangerousEnvKey(key)) {
      if (strict) {
        throw new Error(`Environment variable "${key}" is blocked for security reasons`);
      }
      continue;
    }
    const rawVal = item.value === undefined || item.value === null ? "" : String(item.value);
    if (rawVal.includes("\0") || key.includes("\0")) {
      if (strict) {
        throw new Error(`Environment variable "${key}" contains invalid NUL characters`);
      }
      continue;
    }
    if (rawVal.length > MAX_ENV_VALUE_LENGTH) {
      if (strict) {
        throw new Error(`Environment variable "${key}" exceeds ${MAX_ENV_VALUE_LENGTH} characters`);
      }
      continue;
    }
    if (deduped.size >= MAX_PROJECT_ENV_VARS && !deduped.has(key)) {
      if (strict) {
        throw new Error(`At most ${MAX_PROJECT_ENV_VARS} project environment variables are supported`);
      }
      break;
    }
    deduped.set(key, rawVal);
  }

  const entries: ProjectEnvEntry[] = [];
  const map: Record<string, string> = {};
  for (const [key, value] of deduped.entries()) {
    entries.push({ key, value });
    map[key] = value;
  }
  return { entries, map };
}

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
  projectsFile: string = defaultProjectsFilePath()
): StoredProjectRecord[] {
  const parsed = readJsonObjectSafe(projectsFile);
  if (!parsed.exists || parsed.error) return [];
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
  const projects = readProjectRegistry(projectsFile);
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
  const current = readProjectRegistry(projectsFile);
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
  const current = readProjectRegistry(projectsFile);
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
  const current = readProjectRegistry(projectsFile);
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

export function removeProjectFromRegistry(
  projectPath: string,
  projectsFile: string = defaultProjectsFilePath()
): StoredProjectRecord[] {
  return removeProjectsFromRegistry({ projectPath }, projectsFile).projects;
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
    } else if (VALID_PERMISSION_MODES.has(patch.defaultPermissionMode)) {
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
export function readProjectRuntimeOverrides(cwd: string): ProjectRuntimeOverrides {
  if (!cwd) {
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
 * 校验目标路径是否真实位于 Pi 会话目录之内、未越界符号链接，且首行为有效 Pi session header。
 */
export function assertValidSessionFilePath(
  sessionPath: string,
  piAgentHomeDir?: string
): { realPath: string; header: Record<string, any>; restText: string } {
  const trimmed = sessionPath?.trim();
  if (!trimmed) {
    throw new Error("Session file path is required");
  }
  if (!fs.existsSync(trimmed)) {
    throw new Error(`Session file does not exist: ${trimmed}`);
  }
  const stat = fs.lstatSync(trimmed);
  if (stat.isSymbolicLink()) {
    throw new Error("Refusing to operate on symbolic link session file");
  }
  const realPath = fs.realpathSync.native(trimmed);
  if (!isInsideAuthorizedSessionsRoot(realPath, piAgentHomeDir)) {
    throw new Error("Session file lies outside Equaxis sessions directory");
  }
  if (path.extname(realPath).toLowerCase() !== ".jsonl") {
    throw new Error("Refusing non-.jsonl session file operation");
  }
  const fileStat = fs.statSync(realPath);
  if (!fileStat.isFile()) {
    throw new Error("Target session path is not a regular file");
  }

  const content = fs.readFileSync(realPath, "utf8");
  const nlIdx = content.indexOf("\n");
  const firstLine = (nlIdx === -1 ? content : content.slice(0, nlIdx)).replace(/\r$/, "");
  const restText = nlIdx === -1 ? "" : content.slice(nlIdx + 1);
  let header: Record<string, any>;
  try {
    header = JSON.parse(firstLine) as Record<string, any>;
  } catch {
    throw new Error("Session file header is not valid JSON");
  }
  if (!header || typeof header !== "object" || header.type !== "session") {
    throw new Error("Target file is not a valid Equaxis session JSONL file");
  }

  return { realPath, header, restText };
}

export function deleteSessionFileSafe(
  sessionPath: string,
  piAgentHomeDir?: string,
  sessionIndex?: SessionIndexStore
): void {
  const { realPath } = assertValidSessionFilePath(sessionPath, piAgentHomeDir);
  // Windows 下刚停止运行中的 Agent 子进程可能短暂占用文件句柄，使用有界重试避免删失败
  fs.rmSync(realPath, { force: false, maxRetries: 5, retryDelay: 60 });
  if (sessionIndex && !sessionIndex.isClosed()) {
    sessionIndex.removePath(realPath);
  }
}

const TRANSIENT_WIN_LOCK_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const DEFAULT_WIN_LOCK_RETRY_DELAYS_MS = [15, 30, 60, 120, 200] as const;

function sleepSyncBestEffort(delayMs: number): void {
  if (!(delayMs > 0)) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.trunc(delayMs));
  } catch {
    const until = Date.now() + delayMs;
    while (Date.now() < until) {
      // fallback busy wait when SharedArrayBuffer is unavailable
    }
  }
}

function runSyncWithWinLockRetry<T>(
  op: () => T,
  delaysMs: readonly number[] = DEFAULT_WIN_LOCK_RETRY_DELAYS_MS
): T {
  let attempt = 0;
  while (true) {
    try {
      return op();
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code ?? "";
      if (!TRANSIENT_WIN_LOCK_CODES.has(code) || attempt >= delaysMs.length) {
        throw err;
      }
      sleepSyncBestEffort(delaysMs[attempt]);
      attempt += 1;
    }
  }
}

/**
 * 将会话文件归属到指定项目目录：重写第 1 行 header.cwd 并原子迁移到对应编码目录。
 */
export function reassignSessionFileSafe(params: {
  sessionPath: string;
  targetCwd: string;
  piAgentHomeDir?: string;
  sessionIndex?: SessionIndexStore;
  retryDelaysMs?: readonly number[];
  fsOps?: Pick<typeof fs, "writeFileSync" | "renameSync" | "unlinkSync" | "existsSync">;
}): { newPath: string; newCwd: string } {
  const fsApi = params.fsOps ?? fs;
  const retryDelays = params.retryDelaysMs ?? DEFAULT_WIN_LOCK_RETRY_DELAYS_MS;
  const targetResolved = path.resolve(params.targetCwd);
  if (isRootFilesystemPath(targetResolved) || !isExistingDirectory(targetResolved)) {
    throw new Error(`Invalid target project directory: ${targetResolved}`);
  }

  const { realPath, header, restText } = assertValidSessionFilePath(
    params.sessionPath,
    params.piAgentHomeDir
  );

  const nextHeader = { ...header, cwd: targetResolved };
  const nextContent =
    restText.length > 0
      ? `${JSON.stringify(nextHeader)}\n${restText}`
      : `${JSON.stringify(nextHeader)}\n`;

  const destDir = getPiEncodedSessionDir(targetResolved, params.piAgentHomeDir);
  fs.mkdirSync(destDir, { recursive: true });
  const baseName = path.basename(realPath);
  let destPath = path.join(destDir, baseName);

  const sameDestination =
    normalizePathForCompare(realPath) === normalizePathForCompare(destPath);
  if (!sameDestination && fsApi.existsSync(destPath)) {
    const stem = path.basename(baseName, ".jsonl");
    destPath = path.join(destDir, `${stem}-${Date.now()}.jsonl`);
  }

  const tmpPath = path.join(
    destDir,
    `.${baseName}.${process.pid}.${Date.now()}.tmp`
  );
  try {
    fsApi.writeFileSync(tmpPath, nextContent, "utf8");
    try {
      runSyncWithWinLockRetry(() => fsApi.renameSync(tmpPath, destPath), retryDelays);
    } catch (renameErr) {
      const code = (renameErr as NodeJS.ErrnoException | undefined)?.code ?? "";
      if (sameDestination && process.platform === "win32" && TRANSIENT_WIN_LOCK_CODES.has(code)) {
        // 同路径迁移遇到 Windows 文件锁占用时，回退重试直接覆写目标文件
        runSyncWithWinLockRetry(
          () => fsApi.writeFileSync(destPath, nextContent, "utf8"),
          retryDelays
        );
      } else {
        throw renameErr;
      }
    }
    if (!sameDestination && fsApi.existsSync(realPath)) {
      try {
        runSyncWithWinLockRetry(() => fsApi.unlinkSync(realPath), retryDelays);
      } catch (unlinkErr) {
        if (fsApi.existsSync(destPath)) {
          try {
            fsApi.unlinkSync(destPath);
          } catch {
            // catch-ok: 回滚删除目标文件仅尽力而为，保留并抛出原始 unlinkErr 避免掩盖主错误
          }
        }
        throw unlinkErr;
      }
    }
  } finally {
    if (fsApi.existsSync(tmpPath)) {
      try {
        fsApi.unlinkSync(tmpPath);
      } catch {
        // catch-ok: 清理临时迁移文件失败仅作收尾忽略，避免覆盖主流程结果或抛出次要异常
      }
    }
  }

  if (params.sessionIndex && !params.sessionIndex.isClosed()) {
    if (!sameDestination) {
      params.sessionIndex.removePath(realPath);
    }
    params.sessionIndex.syncSessionFile(destPath);
  }

  return { newPath: destPath, newCwd: targetResolved };
}

export function formatSessionExport(
  detail: SessionDetailPayload,
  format: "json" | "markdown" | "html"
): SessionExportResult {
  return formatSessionExportDocument(detail, format);
}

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
  query?: string;
  filter?: "all" | "unassigned" | "archived";
  limit?: number;
}): GlobalSessionEntry[] {
  const scratchCompare = normalizePathForCompare(params.scratchSessionsDir);
  const projectByPath = new Map<string, StoredProjectRecord>();
  for (const project of params.registeredProjects) {
    projectByPath.set(normalizePathForCompare(project.path), project);
  }

  const sessionPaths = params.sessions
    .map((s) => s.path)
    .filter((p): p is string => typeof p === "string" && p.trim().length > 0);

  let ephemeralStore: SessionIndexStore | null = null;
  let activeStore: SessionIndexStore | null =
    params.sessionIndex && !params.sessionIndex.isClosed() ? params.sessionIndex : null;

  if (!activeStore && sessionPaths.length > 0) {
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
    const indexedByPathKey = activeStore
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
          const haystack = `${entry.name} ${entry.customName ?? ""} ${entry.firstMessage} ${entry.cwd} ${entry.registeredProjectName ?? ""} ${entry.id} ${searchText}`.toLowerCase();
          return terms.every((term) => haystack.includes(term));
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

  const indexedRecords = canPreFilterInIndex
    ? params.sessionIndex.searchIndexedSessions({
        query: trimmedQuery,
        cwd: params.cwd,
        fromMs: params.fromMs,
        toMs: params.toMs
      })
    : params.sessionIndex.listIndexedSessions({
        cwd: params.cwd,
        fromMs: params.fromMs,
        toMs: params.toMs
      });

  const sessions = indexedRecords.map((rec) => indexedSessionToDesktopInfo(rec));
  return buildGlobalSessionEntries({
    sessions,
    registeredProjects: params.registeredProjects,
    sessionMeta: params.sessionMeta,
    scratchSessionsDir: params.scratchSessionsDir,
    sessionIndex: params.sessionIndex,
    skipIndexSync: true,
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
