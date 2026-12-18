import type {
  DesktopSessionInfo,
  GitWorktreeInfo,
  RegisteredProjectItem,
  SessionMetaOverride
} from "@shared/protocol";
import { createTranslator, type Locale, type TranslatorFn } from "./i18n";
import { redactSessionPreview } from "@shared/session-naming";
import { filterSessionsByMode, type SessionMode } from "./session-order";
import { isSwarmWorkerSession } from "./swarm-sessions";

/** 侧边栏项目折叠状态持久化存储键 */
export const SIDEBAR_COLLAPSED_STORAGE_KEY = "equaxis.sidebar.collapsedGroups.v1";

/** 侧边栏会话分组依据持久化存储键 */
export const SESSION_GROUP_BY_STORAGE_KEY = "equaxis.desktop.sessionGroupBy.v1";

/** 侧边栏支持的会话分组维度 */
export type SessionGroupBy = "project" | "repo" | "environment" | "status" | "recent";

const VALID_GROUP_BYS = new Set<SessionGroupBy>([
  "project",
  "repo",
  "environment",
  "status",
  "recent"
]);

/**
 * 安全读取持久化保存的侧边栏会话分组依据，缺失或非法时回退为 `project`。
 */
export function readSessionGroupBy(): SessionGroupBy {
  if (typeof localStorage === "undefined") return "project";
  try {
    const raw = localStorage.getItem(SESSION_GROUP_BY_STORAGE_KEY) as SessionGroupBy | null;
    if (raw && VALID_GROUP_BYS.has(raw)) return raw;
  } catch {
    // catch-ok: 忽略无痕模式或存储受限异常
  }
  return "project";
}

/**
 * 安全写入侧边栏会话分组依据至本地存储。
 */
export function writeSessionGroupBy(groupBy: SessionGroupBy): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(SESSION_GROUP_BY_STORAGE_KEY, groupBy);
  } catch {
    // catch-ok: 忽略无痕模式或存储配额限制异常
  }
}

/**
 * 将时间戳或 ISO 字符串格式化为侧边栏紧凑相对时长（`<1m`、`5m`、`21h`、`4d`、`1y`）。
 */
export function formatCompactRelativeAge(
  isoOrMs: string | number | undefined,
  nowMs = Date.now()
): string {
  if (isoOrMs === undefined || isoOrMs === null || isoOrMs === "") return "";
  const ts = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs);
  if (!Number.isFinite(ts)) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return "<1m";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h`;
  if (diffSec < 31_536_000) return `${Math.floor(diffSec / 86400)}d`;
  return `${Math.floor(diffSec / 31_536_000)}y`;
}

/** 多项目视图下每个项目组默认展示的最大会话条数 */
export const SIDEBAR_DEFAULT_VISIBLE_SESSIONS = 6;

/**
 * 侧边栏项目/维度分组数据结构（兼容项目、Repo、环境、状态、未归属与全量视图）。
 */
export interface SidebarProjectGroup {
  /** 分组唯一标识 */
  key: string;
  /** 分组类型 */
  kind: "project" | "unassigned" | "all" | "repo" | "environment" | "status";
  /** 分组展示名称 */
  label: string;
  /** 分组对应工作区路径（非路径维度为空字符串） */
  path: string;
  /** 目录在磁盘上是否存在 */
  exists: boolean;
  /** 是否为当前活跃工作区所属项目或仓库 */
  isActiveProject: boolean;
  /** 是否置顶 */
  pinned: boolean;
  /** 最近打开时间戳（毫秒） */
  lastOpenedAt: number;
  /** 组内会话总数 */
  totalCount: number;
  /** 组内正在运行中的会话数量 */
  runningCount: number;
  /** 组内普通会话列表 */
  items: DesktopSessionInfo[];
  /** 收纳隐藏于折叠入口内的 Swarm Worker 子会话列表 */
  swarmItems?: DesktopSessionInfo[];
  /** 正在运行中的 Swarm Worker 子会话数 */
  swarmRunningCount?: number;
  /** 来源为注册表项目时附带的完整项目元数据 */
  registeredProject?: RegisteredProjectItem;
}

/**
 * 构建侧边栏分组列表的入参。
 */
export interface BuildSidebarProjectGroupsParams {
  /** 已注册项目列表 */
  registeredProjects: readonly RegisteredProjectItem[];
  /** 已按状态过滤和排序的会话列表 */
  sessions: readonly DesktopSessionInfo[];
  /** 当前活跃工作区目录 */
  activeCwd: string;
  /** 分组方式 */
  sessionGroupBy: SessionGroupBy;
  /** 当前界面是否为简体中文 */
  isZh: boolean;
  /** 可选搜索关键词 */
  searchQuery?: string;
  /** 可选会话元数据覆盖（用于匹配自定义重命名） */
  sessionMeta?: Record<string, SessionMetaOverride>;
  /** 处于待审批状态的会话 ID 集合（用于按状态分组） */
  pendingApprovalSessionIds?: ReadonlySet<string>;
  /** 处于运行中状态的会话 ID 集合（用于按状态分组） */
  runningSessionIds?: ReadonlySet<string>;
}

/**
 * 解析分组可见会话裁剪结果的返回值。
 */
export interface ResolvedGroupVisibleItems {
  /** 当前应当渲染的会话条目 */
  visibleItems: DesktopSessionInfo[];
  /** 被折叠隐藏的会话数量 */
  hiddenCount: number;
}

/**
 * 规范化项目或会话工作区路径键，消除首尾空白、Windows 盘符大小写及正反斜杠差异。
 */
export function normalizeProjectPathKey(rawPath: string): string {
  if (typeof rawPath !== "string") return "";
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0")) return "";

  const hadBackslash = trimmed.includes("\\");
  let norm = trimmed.replace(/\\/g, "/");
  if (norm.startsWith("//")) {
    norm = `//${norm.slice(2).replace(/\/+/g, "/")}`;
  } else {
    norm = norm.replace(/\/+/g, "/");
  }

  // 非根路径移除尾部多余斜杠（保留 "/" 与 "C:/" 等根目录形态）
  if (norm.length > 1 && !/^[A-Za-z]:\/$/.test(norm)) {
    norm = norm.replace(/\/+$/, "");
  }

  // Windows 盘符路径与含反斜杠路径统一转为小写做跨平台稳定对比
  if (/^[A-Za-z]:(?:\/|$)/.test(norm) || hadBackslash) {
    norm = norm.toLowerCase();
  }
  return norm;
}

/**
 * 从路径字符串中提取末尾目录名作为默认项目展示名称。
 */
function extractBasename(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return "workspace";
  const parts = trimmed.split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] ?? trimmed;
}

const INTERNAL_WORKTREE_PATH_RE =
  /(?:^|\/)(?:\.pi\/runtime\/worktrees|\.worktrees|\.equaxis\/worktrees)(?:\/|$)/;

const INTERNAL_COMPANION_WORKSPACE_RE =
  /(?:^|\/)\.pi\/companion\/workspaces(?:\/|$)/;

function normalizeSlashPathLower(rawPath: string): string {
  if (typeof rawPath !== "string") return "";
  return rawPath.trim().replace(/\\/g, "/").toLowerCase();
}

/**
 * 判断路径是否位于内部 Worktree 隔离目录（用于过滤误注册的伪项目）。
 */
export function isInternalWorktreePath(rawPath: string): boolean {
  const norm = normalizeSlashPathLower(rawPath);
  return Boolean(norm && INTERNAL_WORKTREE_PATH_RE.test(norm));
}

/**
 * 判断路径是否位于项目内部 Companion 队友工作区（不得独立成顶层侧栏项目）。
 */
export function isInternalCompanionWorkspacePath(rawPath: string): boolean {
  const norm = normalizeSlashPathLower(rawPath);
  return Boolean(norm && INTERNAL_COMPANION_WORKSPACE_RE.test(norm));
}

function getRelativeProjectSubPath(parentNormKey: string, targetNormPath: string): string {
  const prefix = parentNormKey.endsWith("/") ? parentNormKey : `${parentNormKey}/`;
  if (!targetNormPath.startsWith(prefix)) return "";
  return targetNormPath.slice(parentNormKey.length);
}

/**
 * 判断相对子路径是否属于项目内部隔离目录（Worktree 或 Companion 队友工作区）。
 */
function isInternalProjectSubPath(parentNormKey: string, targetNormPath: string): boolean {
  if (
    /\/\.equaxis\/projects\/[^/]+\/(?:runtime\/worktrees|companion\/workspaces)(?:\/|$)/i.test(targetNormPath)
  ) {
    return true;
  }
  const rel = getRelativeProjectSubPath(parentNormKey, targetNormPath);
  if (!rel) return false;
  return (
    rel.startsWith("/.worktrees/") ||
    rel.startsWith("/.equaxis/worktrees/") ||
    rel.startsWith("/.equaxis/runtime/worktrees/") ||
    rel.startsWith("/.equaxis/companion/workspaces/") ||
    rel.startsWith("/.pi/runtime/worktrees/") ||
    rel.startsWith("/.pi/companion/workspaces/")
  );
}

/**
 * 在已有项目键集合中查找最长的父目录前缀匹配项（用于将 Worktree 会话归入主项目）。
 */
function findLongestPrefixProjectKey(
  targetNormPath: string,
  sortedKeysDesc: readonly string[]
): string | null {
  if (!targetNormPath) return null;
  for (const projKey of sortedKeysDesc) {
    const prefix = projKey.endsWith("/") ? projKey : `${projKey}/`;
    if (targetNormPath.startsWith(prefix)) {
      return projKey;
    }
  }
  return null;
}

/**
 * 判断单条会话是否命中搜索关键词（匹配自定义名、标题、首条消息、分支、会话 ID 或路径）。
 */
function sessionMatchesQuery(
  session: DesktopSessionInfo,
  normalizedQuery: string,
  sessionMeta?: Record<string, SessionMetaOverride>
): boolean {
  const meta = sessionMeta?.[session.id];
  const candidates = [
    redactSessionPreview(meta?.customName),
    redactSessionPreview(session.name),
    redactSessionPreview(session.firstMessage),
    session.branch,
    session.id,
    extractBasename(session.cwd || "")
  ];
  return candidates.some(
    (field) => typeof field === "string" && field.toLowerCase().includes(normalizedQuery)
  );
}

function isScratchSessionPath(rawPath: string): boolean {
  const norm = normalizeProjectPathKey(rawPath);
  return /\/\.equaxis\/scratch-sessions(?:\/|$)/.test(norm);
}

/**
 * The code sidebar is a project list, not the global session index. Filter
 * before pinning, search and quick-switch so hidden history cannot reappear
 * under a different grouping or a registered parent of the removed project.
 */
export function listSidebarSessions(
  sessions: readonly DesktopSessionInfo[],
  meta: Record<string, SessionMetaOverride>,
  mode: SessionMode,
  registeredProjects: readonly RegisteredProjectItem[],
  worktrees: readonly Pick<GitWorktreeInfo, "path" | "isMain">[] = []
) {
  const candidates = filterSessionsByMode(sessions, meta, mode);
  if (mode === "chat") return candidates;
  const isVisible = createSidebarWorkspaceFilter(registeredProjects, worktrees);
  return candidates.filter(session => isVisible(session.cwd));
}

export function createSidebarWorkspaceFilter(
  registeredProjects: readonly RegisteredProjectItem[] = [],
  worktrees: readonly Pick<GitWorktreeInfo, "path" | "isMain">[] = []
) {
  const roots = new Set<string>();
  for (const project of registeredProjects) {
    if (
      !project.exists ||
      isInternalWorktreePath(project.path) ||
      isInternalCompanionWorkspacePath(project.path)
    ) {
      continue;
    }
    const key = normalizeProjectPathKey(project.path);
    if (key) roots.add(key);
    if (
      project.canonicalPath &&
      !isInternalWorktreePath(project.canonicalPath) &&
      !isInternalCompanionWorkspacePath(project.canonicalPath)
    ) {
      const canonKey = normalizeProjectPathKey(project.canonicalPath);
      if (canonKey) roots.add(canonKey);
    }
  }
  if (worktrees.length > 0 && roots.size > 0) {
    const mainWorktreeRegistered = worktrees.some((wt) => {
      if (!wt?.isMain) return false;
      const key = normalizeProjectPathKey(wt.path);
      return Boolean(key && roots.has(key));
    });
    if (mainWorktreeRegistered) {
      for (const wt of worktrees) {
        const wtKey = normalizeProjectPathKey(wt?.path ?? "");
        if (wtKey) roots.add(wtKey);
      }
    }
  }
  const keys = [...roots].sort((a, b) => b.length - a.length);
  return (cwd: string) => {
    const key = normalizeProjectPathKey(cwd);
    if (roots.has(key) || isScratchSessionPath(key)) return true;
    const parent = findLongestPrefixProjectKey(key, keys);
    return Boolean(parent && isInternalProjectSubPath(parent, key));
  };
}

function stripWorktreeRawSuffix(rawPath: string): string {
  return rawPath
    .trim()
    .replace(
      /(?:[/\\])(?:\.pi[/\\](?:runtime[/\\]worktrees|companion[/\\]workspaces)|\.worktrees|\.equaxis[/\\]worktrees)(?:[/\\].*)?$/i,
      ""
    );
}

/**
 * 将已置顶的普通会话抽离至独立列表，确保下方各分组不再重复出现。
 */
export function partitionPinnedSessions(params: {
  sessions: readonly DesktopSessionInfo[];
  sessionMeta?: Record<string, SessionMetaOverride>;
  searchQuery?: string;
  registeredProjects?: readonly RegisteredProjectItem[];
}): { pinnedSessions: DesktopSessionInfo[]; regularSessions: DesktopSessionInfo[] } {
  const { sessions, sessionMeta, searchQuery, registeredProjects } = params;
  const q = typeof searchQuery === "string" ? searchQuery.trim().toLowerCase() : "";
  const pinnedSessions: DesktopSessionInfo[] = [];
  const regularSessions: DesktopSessionInfo[] = [];

  for (const session of sessions) {
    if (!isSwarmWorkerSession(session) && Boolean(sessionMeta?.[session.id]?.pinned)) {
      if (!q) {
        pinnedSessions.push(session);
        continue;
      }
      const normSession = normalizeProjectPathKey(session.cwd);
      const projectMatched =
        Boolean(registeredProjects?.length && normSession) &&
        registeredProjects!.some((proj) => {
          const normProj = normalizeProjectPathKey(proj.path);
          if (!normProj) return false;
          const prefix = normProj.endsWith("/") ? normProj : `${normProj}/`;
          if (normSession !== normProj && !normSession.startsWith(prefix)) return false;
          return (
            (typeof proj.name === "string" && proj.name.toLowerCase().includes(q)) ||
            proj.path.toLowerCase().includes(q) ||
            normProj.includes(q)
          );
        });
      if (projectMatched || sessionMatchesQuery(session, q, sessionMeta)) {
        pinnedSessions.push(session);
      }
      continue;
    }
    regularSessions.push(session);
  }

  return { pinnedSessions, regularSessions };
}

function finalizeBucketGroups(
  rawGroups: Iterable<SidebarProjectGroup>,
  q: string,
  sessionMeta: Record<string, SessionMetaOverride> | undefined,
  keepEmpty: boolean
): SidebarProjectGroup[] {
  const result: SidebarProjectGroup[] = [];
  for (const group of rawGroups) {
    const rawSwarmItems = group.swarmItems ?? [];
    if (!keepEmpty && group.items.length === 0 && rawSwarmItems.length === 0) {
      continue;
    }
    if (q) {
      const groupMatched =
        group.label.toLowerCase().includes(q) ||
        group.path.toLowerCase().includes(q) ||
        normalizeProjectPathKey(group.path).includes(q);
      const matchedItems = group.items.filter((s) => sessionMatchesQuery(s, q, sessionMeta));
      const matchedSwarm = rawSwarmItems.filter((s) => sessionMatchesQuery(s, q, sessionMeta));
      if (!groupMatched && matchedItems.length === 0 && matchedSwarm.length === 0) {
        continue;
      }
      const nextItems = groupMatched ? group.items : matchedItems;
      const nextSwarm = groupMatched ? rawSwarmItems : matchedSwarm;
      if (!keepEmpty && nextItems.length === 0 && nextSwarm.length === 0) {
        continue;
      }
      result.push({
        ...group,
        items: nextItems,
        totalCount: nextItems.length,
        runningCount: nextItems.filter((s) => s.isRunning).length,
        ...(nextSwarm.length > 0
          ? {
              swarmItems: nextSwarm,
              swarmRunningCount: nextSwarm.filter((s) => s.isRunning).length
            }
          : { swarmItems: undefined, swarmRunningCount: 0 })
      });
    } else {
      result.push({
        ...group,
        totalCount: group.items.length,
        runningCount: group.items.filter((s) => s.isRunning).length,
        ...(rawSwarmItems.length > 0
          ? {
              swarmItems: rawSwarmItems,
              swarmRunningCount: rawSwarmItems.filter((s) => s.isRunning).length
            }
          : { swarmItems: undefined, swarmRunningCount: 0 })
      });
    }
  }
  return result;
}

function pushSessionToGroup(group: SidebarProjectGroup, session: DesktopSessionInfo): void {
  if (isSwarmWorkerSession(session)) {
    if (!group.swarmItems) group.swarmItems = [];
    group.swarmItems.push(session);
  } else {
    group.items.push(session);
  }
}

/**
 * 构建侧边栏多维度分组树：
 * - `recent`（无）：返回单组 `__all__`；
 * - `repo`：按代码仓库根路径聚合（Worktree 并入主仓库，无 Repo 归入末尾）；
 * - `environment`：按执行环境（本地 / Worktree / 临时空间）分组；
 * - `status`：按会话状态（待审批 / 运行中 / 已归档 / 空闲）分组；
 * - `project`：聚合全部有效已注册项目、活跃目录与底部 `__unassigned__`。
 */
export function buildSidebarProjectGroups(
  params: BuildSidebarProjectGroupsParams
): SidebarProjectGroup[] {
  const {
    registeredProjects,
    sessions,
    activeCwd,
    sessionGroupBy,
    isZh,
    searchQuery,
    sessionMeta,
    pendingApprovalSessionIds,
    runningSessionIds
  } = params;
  const q = typeof searchQuery === "string" ? searchQuery.trim().toLowerCase() : "";
  let locale: Locale = "en";
  if (isZh) {
    locale = "zh";
  }
  const t = createTranslator(locale);

  if (sessionGroupBy === "recent") {
    const matched = q
      ? sessions.filter((s) => sessionMatchesQuery(s, q, sessionMeta))
      : [...sessions];
    const items = matched.filter((s) => !isSwarmWorkerSession(s));
    const swarmItems = matched.filter((s) => isSwarmWorkerSession(s));
    return [
      {
        key: "__all__",
        kind: "all",
        label: t("sx.sidebar.allSessions"),
        path: activeCwd,
        exists: true,
        isActiveProject: true,
        pinned: false,
        lastOpenedAt: Date.now(),
        totalCount: items.length,
        runningCount: items.filter((s) => s.isRunning).length,
        items,
        ...(swarmItems.length > 0
          ? {
              swarmItems,
              swarmRunningCount: swarmItems.filter((s) => s.isRunning).length
            }
          : {})
      }
    ];
  }

  if (sessionGroupBy === "repo") {
    const activeRepoNorm = normalizeProjectPathKey(stripWorktreeRawSuffix(activeCwd));
    const projectByNorm = new Map<string, RegisteredProjectItem>();
    for (const proj of registeredProjects) {
      if (!proj?.exists) continue;
      const normProj = normalizeProjectPathKey(proj.path);
      if (!normProj || isInternalWorktreePath(normProj)) continue;
      if (!projectByNorm.has(normProj)) projectByNorm.set(normProj, proj);
    }
    const sortedProjKeysDesc = Array.from(projectByNorm.keys()).sort((a, b) => b.length - a.length);
    const repoBuckets = new Map<string, SidebarProjectGroup>();
    const repoLatestUpdated = new Map<string, number>();

    for (const session of sessions) {
      const scratch = isScratchSessionPath(session.cwd);
      let bucketKey = "repo:__no_repo__";
      let bucketLabel = t("sx.sidebar.repoNone");
      let bucketPath = "";
      let isActiveRepo = false;

      if (!scratch) {
        const strippedRaw = stripWorktreeRawSuffix(session.cwd);
        const repoNorm = normalizeProjectPathKey(strippedRaw);
        const exactProj = repoNorm ? projectByNorm.get(repoNorm) : undefined;
        const prefixProjKey = exactProj
          ? repoNorm
          : findLongestPrefixProjectKey(repoNorm, sortedProjKeysDesc);
        const matchedProj = prefixProjKey ? projectByNorm.get(prefixProjKey) : undefined;
        const resolvedNorm = matchedProj ? prefixProjKey! : repoNorm;
        if (resolvedNorm) {
          bucketKey = `repo:${resolvedNorm}`;
          bucketPath = matchedProj?.path || strippedRaw;
          bucketLabel = matchedProj?.name?.trim() || extractBasename(bucketPath);
          isActiveRepo = Boolean(activeRepoNorm && (activeRepoNorm === resolvedNorm || activeRepoNorm.startsWith(`${resolvedNorm}/`)));
        }
      }

      let bucket = repoBuckets.get(bucketKey);
      if (!bucket) {
        bucket = {
          key: bucketKey,
          kind: "repo",
          label: bucketLabel,
          path: bucketPath,
          exists: bucketKey !== "repo:__no_repo__",
          isActiveProject: isActiveRepo,
          pinned: false,
          lastOpenedAt: 0,
          totalCount: 0,
          runningCount: 0,
          items: [],
          swarmItems: [],
          swarmRunningCount: 0
        };
        repoBuckets.set(bucketKey, bucket);
      }
      pushSessionToGroup(bucket, session);
      const updatedTs = Date.parse(session.updatedAt) || 0;
      if (updatedTs > (repoLatestUpdated.get(bucketKey) ?? 0)) {
        repoLatestUpdated.set(bucketKey, updatedTs);
      }
    }

    const visibleRepoGroups = finalizeBucketGroups(repoBuckets.values(), q, sessionMeta, false);
    visibleRepoGroups.sort((a, b) => {
      if (a.key === "repo:__no_repo__") return 1;
      if (b.key === "repo:__no_repo__") return -1;
      if (a.isActiveProject !== b.isActiveProject) return a.isActiveProject ? -1 : 1;
      const updDiff = (repoLatestUpdated.get(b.key) ?? 0) - (repoLatestUpdated.get(a.key) ?? 0);
      if (updDiff !== 0) return updDiff;
      return a.label.localeCompare(b.label);
    });
    return visibleRepoGroups;
  }

  if (sessionGroupBy === "environment") {
    const envOrder: Array<{ key: string; label: string }> = [
      { key: "env:local", label: t("sx.sidebar.envLocal") },
      { key: "env:worktree", label: t("sx.sidebar.envWorktree") },
      { key: "env:scratch", label: t("sx.sidebar.envScratch") }
    ];
    const envBuckets = new Map<string, SidebarProjectGroup>(
      envOrder.map(({ key, label }) => [
        key,
        {
          key,
          kind: "environment",
          label,
          path: "",
          exists: true,
          isActiveProject: false,
          pinned: false,
          lastOpenedAt: 0,
          totalCount: 0,
          runningCount: 0,
          items: [],
          swarmItems: [],
          swarmRunningCount: 0
        }
      ])
    );

    for (const session of sessions) {
      const targetKey = isScratchSessionPath(session.cwd)
        ? "env:scratch"
        : isInternalWorktreePath(session.cwd)
          ? "env:worktree"
          : "env:local";
      const bucket = envBuckets.get(targetKey);
      if (bucket) pushSessionToGroup(bucket, session);
    }

    return finalizeBucketGroups(
      envOrder.map(({ key }) => envBuckets.get(key)!),
      q,
      sessionMeta,
      false
    );
  }

  if (sessionGroupBy === "status") {
    const statusOrder: Array<{ key: string; label: string }> = [
      { key: "status:approval", label: t("sx.sidebar.statusApproval") },
      { key: "status:running", label: t("sx.sidebar.statusRunning") },
      { key: "status:archived", label: t("sx.sidebar.statusArchived") },
      { key: "status:idle", label: t("sx.sidebar.statusIdle") }
    ];
    const statusBuckets = new Map<string, SidebarProjectGroup>(
      statusOrder.map(({ key, label }) => [
        key,
        {
          key,
          kind: "status",
          label,
          path: "",
          exists: true,
          isActiveProject: false,
          pinned: false,
          lastOpenedAt: 0,
          totalCount: 0,
          runningCount: 0,
          items: [],
          swarmItems: [],
          swarmRunningCount: 0
        }
      ])
    );

    for (const session of sessions) {
      const targetKey = pendingApprovalSessionIds?.has(session.id)
        ? "status:approval"
        : session.isRunning || runningSessionIds?.has(session.id)
          ? "status:running"
          : sessionMeta?.[session.id]?.archived
            ? "status:archived"
            : "status:idle";
      const bucket = statusBuckets.get(targetKey);
      if (bucket) pushSessionToGroup(bucket, session);
    }

    return finalizeBucketGroups(
      statusOrder.map(({ key }) => statusBuckets.get(key)!),
      q,
      sessionMeta,
      false
    );
  }

  const activeNormKey = normalizeProjectPathKey(activeCwd);
  const groupByNormPath = new Map<string, SidebarProjectGroup>();
  const aliasGroupByNormPath = new Map<string, SidebarProjectGroup>();

  // 1. 收集所有有效已注册项目（自动过滤已失效项目并按规范化路径去重）
  for (const project of registeredProjects) {
    if (!project || !project.exists) continue;
    const normPath = normalizeProjectPathKey(project.path);
    if (!normPath || isInternalWorktreePath(normPath) || isInternalCompanionWorkspacePath(normPath)) {
      continue;
    }
    const canonNorm =
      project.canonicalPath &&
      !isInternalWorktreePath(project.canonicalPath) &&
      !isInternalCompanionWorkspacePath(project.canonicalPath)
        ? normalizeProjectPathKey(project.canonicalPath)
        : "";
    const matchesActive = Boolean(
      activeNormKey && (normPath === activeNormKey || (canonNorm && canonNorm === activeNormKey))
    );

    const existing = groupByNormPath.get(normPath);
    if (existing) {
      existing.pinned = existing.pinned || Boolean(project.pinned);
      existing.isActiveProject = existing.isActiveProject || matchesActive;
      if (project.lastOpenedAt > existing.lastOpenedAt) {
        existing.lastOpenedAt = project.lastOpenedAt;
      }
      if (canonNorm && canonNorm !== normPath && !aliasGroupByNormPath.has(canonNorm)) {
        aliasGroupByNormPath.set(canonNorm, existing);
      }
      continue;
    }

    const label = project.name?.trim() || extractBasename(project.path);
    const group: SidebarProjectGroup = {
      key: project.id || normPath,
      kind: "project",
      label,
      path: project.path,
      exists: true,
      isActiveProject: matchesActive,
      pinned: Boolean(project.pinned),
      lastOpenedAt:
        typeof project.lastOpenedAt === "number" && Number.isFinite(project.lastOpenedAt)
          ? project.lastOpenedAt
          : 0,
      totalCount: 0,
      runningCount: 0,
      items: [],
      swarmItems: [],
      swarmRunningCount: 0,
      registeredProject: project
    };
    groupByNormPath.set(normPath, group);
    if (canonNorm && canonNorm !== normPath && !aliasGroupByNormPath.has(canonNorm)) {
      aliasGroupByNormPath.set(canonNorm, group);
    }
  }

  const allProjectKeysDesc = Array.from(
    new Set([...groupByNormPath.keys(), ...aliasGroupByNormPath.keys()])
  ).sort((a, b) => b.length - a.length);

  // 2. 切换到历史会话不会把移除的目录重新加为项目。内部工作树标记所属项目。
  if (activeNormKey && !groupByNormPath.has(activeNormKey) && !aliasGroupByNormPath.has(activeNormKey)) {
    const parent = findLongestPrefixProjectKey(activeNormKey, allProjectKeysDesc);
    if (parent && isInternalProjectSubPath(parent, activeNormKey)) {
      const group = groupByNormPath.get(parent) ?? aliasGroupByNormPath.get(parent);
      if (group) group.isActiveProject = true;
    }
  }

  // 3. 归并每条会话：精确匹配 -> Worktree/子目录最长前缀匹配 -> 未归属分组
  const unassignedItems: DesktopSessionInfo[] = [];
  const unassignedSwarmItems: DesktopSessionInfo[] = [];

  for (const session of sessions) {
    const isSwarmChild = isSwarmWorkerSession(session);
    const pushIntoGroup = (targetGroup: SidebarProjectGroup) => {
      if (isSwarmChild) {
        if (!targetGroup.swarmItems) targetGroup.swarmItems = [];
        targetGroup.swarmItems.push(session);
      } else {
        targetGroup.items.push(session);
      }
    };

    const sessionNorm = normalizeProjectPathKey(session.cwd);
    const exactGroup = sessionNorm
      ? groupByNormPath.get(sessionNorm) ?? aliasGroupByNormPath.get(sessionNorm)
      : undefined;
    if (exactGroup) {
      pushIntoGroup(exactGroup);
      continue;
    }

    const prefixKey = findLongestPrefixProjectKey(sessionNorm, allProjectKeysDesc);
    if (prefixKey) {
      const parentGroup = groupByNormPath.get(prefixKey) ?? aliasGroupByNormPath.get(prefixKey);
      if (parentGroup) {
        pushIntoGroup(parentGroup);
        continue;
      }
    }

    if (isSwarmChild) {
      unassignedSwarmItems.push(session);
    } else {
      unassignedItems.push(session);
    }
  }

  // 4. 应用搜索过滤与统计计数更新
  const visibleProjectGroups = finalizeBucketGroups(groupByNormPath.values(), q, sessionMeta, true);

  // 5. 项目排序：置顶优先 -> 最近打开时间倒序 -> 名称字母序
  visibleProjectGroups.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (b.lastOpenedAt !== a.lastOpenedAt) return b.lastOpenedAt - a.lastOpenedAt;
    const labelCmp = a.label.localeCompare(b.label);
    if (labelCmp !== 0) return labelCmp;
    return a.key.localeCompare(b.key);
  });

  // 6. 未归属/临时会话仅在存在条目时追加在末尾
  const finalUnassignedItems = q
    ? unassignedItems.filter((s) => sessionMatchesQuery(s, q, sessionMeta))
    : unassignedItems;
  const finalUnassignedSwarm = q
    ? unassignedSwarmItems.filter((s) => sessionMatchesQuery(s, q, sessionMeta))
    : unassignedSwarmItems;

  if (finalUnassignedItems.length > 0 || finalUnassignedSwarm.length > 0) {
    visibleProjectGroups.push({
      key: "__unassigned__",
      kind: "unassigned",
      label: t(finalUnassignedItems.every(s => isScratchSessionPath(s.cwd)) &&
        finalUnassignedSwarm.every(s => isScratchSessionPath(s.cwd)) ? "sx.sidebar.scratchOnly" : "sx.sidebar.otherScratch"),
      path: "",
      exists: false,
      isActiveProject: false,
      pinned: false,
      lastOpenedAt: 0,
      totalCount: finalUnassignedItems.length,
      runningCount: finalUnassignedItems.filter((s) => s.isRunning).length,
      items: finalUnassignedItems,
      ...(finalUnassignedSwarm.length > 0
        ? {
            swarmItems: finalUnassignedSwarm,
            swarmRunningCount: finalUnassignedSwarm.filter((s) => s.isRunning).length
          }
        : {})
    });
  }

  return visibleProjectGroups;
}

/**
 * 解析多项目分组内当前应当展示的会话子集与剩余折叠数：
 * - 显式展开、存在搜索词、仅单一项目或条数不超过默认上限时全量展示；
 * - 否则默认截取前 `SIDEBAR_DEFAULT_VISIBLE_SESSIONS` 条，并保证 `activeSessionId` 始终可见。
 */
export function resolveGroupVisibleItems(
  group: SidebarProjectGroup,
  expanded: boolean,
  hasSearchQuery: boolean,
  totalProjectCount: number,
  activeSessionId?: string | null
): ResolvedGroupVisibleItems {
  if (
    expanded ||
    hasSearchQuery ||
    totalProjectCount <= 1 ||
    group.items.length <= SIDEBAR_DEFAULT_VISIBLE_SESSIONS
  ) {
    return {
      visibleItems: [...group.items],
      hiddenCount: 0
    };
  }

  const visibleItems = group.items.slice(0, SIDEBAR_DEFAULT_VISIBLE_SESSIONS);
  if (activeSessionId) {
    const activeIndex = group.items.findIndex((item) => item.id === activeSessionId);
    if (activeIndex >= SIDEBAR_DEFAULT_VISIBLE_SESSIONS) {
      visibleItems.push(group.items[activeIndex]);
    }
  }

  return {
    visibleItems,
    hiddenCount: Math.max(0, group.items.length - visibleItems.length)
  };
}

/**
 * 安全读取持久化保存的侧边栏分组折叠状态映射。
 */
export function readCollapsedGroups(): Record<string, boolean> {
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof key === "string" && key && typeof value === "boolean") {
        result[key] = value;
      }
    }
    return result;
  } catch {
    return {};
  }
}

/**
 * 解析侧边栏分组头部计数文案（统一处理对话模式与代码模式下 5 种分组维度）。
 */
export function resolveSidebarHeaderLabel(params: {
  isChatMode: boolean;
  sessionGroupBy: SessionGroupBy;
  recentTotalCount: number;
  projectGroupCount: number;
  groupCount: number;
  t: TranslatorFn;
}): string {
  const { isChatMode, sessionGroupBy, recentTotalCount, projectGroupCount, groupCount, t } = params;
  if (isChatMode) return t("sx.sidebar.chatSessionsCount", { count: recentTotalCount });
  if (sessionGroupBy === "recent") return t("sx.sidebar.allSessionsCount", { count: recentTotalCount });
  if (sessionGroupBy === "repo") return t("sx.sidebar.reposCount", { count: groupCount });
  if (sessionGroupBy === "environment") return t("sx.sidebar.environmentsCount", { count: groupCount });
  if (sessionGroupBy === "status") return t("sx.sidebar.statusesCount", { count: groupCount });
  return t("sx.sidebar.projectsCount", { count: projectGroupCount });
}

/**
 * 在不分组视图下解析单条会话所属项目的展示徽标文本。
 */
export function resolveSessionProjectLabel(
  sessionCwd: string,
  registeredProjects: readonly RegisteredProjectItem[],
  t: TranslatorFn
): string {
  const normSession = normalizeProjectPathKey(sessionCwd);
  if (!normSession) return t("sx.sidebar.scratchPill");
  let bestMatch: RegisteredProjectItem | null = null;
  let bestLen = -1;
  for (const proj of registeredProjects) {
    const normProj = normalizeProjectPathKey(proj.path);
    if (!normProj) continue;
    const prefix = normProj.endsWith("/") ? normProj : `${normProj}/`;
    if ((normSession === normProj || normSession.startsWith(prefix)) && normProj.length > bestLen) {
      bestLen = normProj.length;
      bestMatch = proj;
    }
  }
  if (bestMatch) return bestMatch.name?.trim() || extractBasename(bestMatch.path);
  if (normSession.includes("/.equaxis/scratch-sessions")) return t("sx.sidebar.scratchPill");
  return extractBasename(sessionCwd);
}

/**
 * 安全写入侧边栏分组折叠状态映射至本地存储。
 */
export function writeCollapsedGroups(map: Record<string, boolean>): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // catch-ok: 忽略无痕模式或 localStorage 存储配额限制异常
  }
}
