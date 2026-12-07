import type {
  DesktopSessionInfo,
  RegisteredProjectItem,
  SessionMetaOverride
} from "@shared/protocol";
import { createTranslator, type Locale } from "./i18n";
import { isSwarmWorkerSession } from "./swarm-sessions";

/** 侧边栏项目折叠状态持久化存储键 */
export const SIDEBAR_COLLAPSED_STORAGE_KEY = "equaxis.sidebar.collapsedGroups.v1";

/** 多项目视图下每个项目组默认展示的最大会话条数 */
export const SIDEBAR_DEFAULT_VISIBLE_SESSIONS = 6;

/**
 * 侧边栏项目分组数据结构（兼容已注册项目、未归属会话与全量视图）。
 */
export interface SidebarProjectGroup {
  /** 分组唯一标识（项目 ID、规范化路径、`__all__` 或 `__unassigned__`） */
  key: string;
  /** 分组类型：真实项目 | 未归属临时会话 | 全部会话视图 */
  kind: "project" | "unassigned" | "all";
  /** 分组展示名称 */
  label: string;
  /** 分组对应工作区路径（未归属组为空字符串） */
  path: string;
  /** 目录在磁盘上是否存在 */
  exists: boolean;
  /** 是否为当前活跃工作区所属项目 */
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
 * 构建侧边栏项目分组列表的入参。
 */
export interface BuildSidebarProjectGroupsParams {
  /** 已注册项目列表 */
  registeredProjects: readonly RegisteredProjectItem[];
  /** 已按状态过滤和排序的会话列表 */
  sessions: readonly DesktopSessionInfo[];
  /** 当前活跃工作区目录 */
  activeCwd: string;
  /** 分组方式：按项目或按最近全部 */
  sessionGroupBy: "project" | "recent";
  /** 当前界面是否为简体中文 */
  isZh: boolean;
  /** 可选搜索关键词 */
  searchQuery?: string;
  /** 可选会话元数据覆盖（用于匹配自定义重命名） */
  sessionMeta?: Record<string, SessionMetaOverride>;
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

/**
 * 判断路径是否位于内部 Worktree 隔离目录（用于过滤误注册的伪项目）。
 */
export function isInternalWorktreePath(rawPath: string): boolean {
  if (typeof rawPath !== "string") return false;
  const norm = rawPath.trim().replace(/\\/g, "/").toLowerCase();
  if (!norm) return false;
  return INTERNAL_WORKTREE_PATH_RE.test(norm);
}

/**
 * 判断相对子路径是否属于项目内部隔离 Worktree 目录。
 */
function isWorktreeSubPath(parentNormKey: string, targetNormPath: string): boolean {
  const prefix = parentNormKey.endsWith("/") ? parentNormKey : `${parentNormKey}/`;
  if (!targetNormPath.startsWith(prefix)) return false;
  const rel = targetNormPath.slice(parentNormKey.length);
  return (
    rel.startsWith("/.worktrees/") ||
    rel.startsWith("/.equaxis/worktrees/") ||
    rel.startsWith("/.pi/runtime/worktrees/")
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
    meta?.customName,
    session.name,
    session.firstMessage,
    session.branch,
    session.id,
    extractBasename(session.cwd || "")
  ];
  return candidates.some(
    (field) => typeof field === "string" && field.toLowerCase().includes(normalizedQuery)
  );
}

/**
 * 构建侧边栏多项目分组树：
 * - `recent` 模式返回单组 `__all__`；
 * - `project` 模式聚合全部有效已注册项目（含 0 会话空白项目）、自动补入活跃目录、
 *   按精确匹配与 Worktree 最长前缀匹配归并会话，未命中者归入底部 `__unassigned__` 分组。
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
    sessionMeta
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

  const activeNormKey = normalizeProjectPathKey(activeCwd);
  const groupByNormPath = new Map<string, SidebarProjectGroup>();

  // 1. 收集所有有效已注册项目（自动过滤已失效项目并按规范化路径去重）
  for (const project of registeredProjects) {
    if (!project || !project.exists) continue;
    const normPath = normalizeProjectPathKey(project.path);
    if (!normPath || isInternalWorktreePath(normPath)) continue;

    const existing = groupByNormPath.get(normPath);
    if (existing) {
      existing.pinned = existing.pinned || Boolean(project.pinned);
      if (project.lastOpenedAt > existing.lastOpenedAt) {
        existing.lastOpenedAt = project.lastOpenedAt;
      }
      continue;
    }

    const label = project.name?.trim() || extractBasename(project.path);
    groupByNormPath.set(normPath, {
      key: project.id || normPath,
      kind: "project",
      label,
      path: project.path,
      exists: true,
      isActiveProject: Boolean(activeNormKey && normPath === activeNormKey),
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
    });
  }

  // 2. 若当前活跃目录未在注册表中且不属于已注册项目的隔离 Worktree，自动补入一组
  if (activeNormKey && !groupByNormPath.has(activeNormKey)) {
    const sortedKeysDesc = Array.from(groupByNormPath.keys()).sort(
      (a, b) => b.length - a.length
    );
    const parentWorktreeKey = findLongestPrefixProjectKey(activeNormKey, sortedKeysDesc);
    if (parentWorktreeKey && isWorktreeSubPath(parentWorktreeKey, activeNormKey)) {
      const parentGroup = groupByNormPath.get(parentWorktreeKey);
      if (parentGroup) {
        parentGroup.isActiveProject = true;
      }
    } else {
      groupByNormPath.set(activeNormKey, {
        key: activeNormKey,
        kind: "project",
        label: extractBasename(activeCwd),
        path: activeCwd.trim(),
        exists: true,
        isActiveProject: true,
        pinned: false,
        lastOpenedAt: Date.now(),
        totalCount: 0,
        runningCount: 0,
        items: [],
        swarmItems: [],
        swarmRunningCount: 0
      });
    }
  }

  // 3. 归并每条会话：精确匹配 -> Worktree/子目录最长前缀匹配 -> 未归属分组
  const sortedProjectKeysDesc = Array.from(groupByNormPath.keys()).sort(
    (a, b) => b.length - a.length
  );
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
    const exactGroup = sessionNorm ? groupByNormPath.get(sessionNorm) : undefined;
    if (exactGroup) {
      pushIntoGroup(exactGroup);
      continue;
    }

    const prefixKey = findLongestPrefixProjectKey(sessionNorm, sortedProjectKeysDesc);
    if (prefixKey) {
      const parentGroup = groupByNormPath.get(prefixKey);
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
  const visibleProjectGroups: SidebarProjectGroup[] = [];
  for (const group of groupByNormPath.values()) {
    const rawSwarmItems = group.swarmItems ?? [];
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
      visibleProjectGroups.push({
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
      visibleProjectGroups.push({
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
      label: t("sx.sidebar.otherScratch"),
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
 * 安全写入侧边栏分组折叠状态映射至本地存储。
 */
export function writeCollapsedGroups(map: Record<string, boolean>): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // 忽略无痕模式或存储配额限制异常
  }
}
