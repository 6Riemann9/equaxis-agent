import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle, ChevronDown, ChevronRight, ChevronsDownUp, ChevronsUpDown,
  ListFilter, Pin, Plus,
  SplitSquareHorizontal, X
} from "lucide-react";
import { COWORK_ENABLED, type DesktopSessionInfo, type GitWorktreeInfo } from "@shared/protocol";
import { resolveSessionDisplayTitle } from "@shared/session-naming";
import { formatShortcutForDisplay } from "@shared/shortcuts";
import { isAskUserApprovalItem } from "../lib/approval-display";
import { useT } from "../lib/i18n";
import { collectActiveSwarmInfoBySession, isSwarmWorkerSession } from "../lib/swarm-sessions";
import { contextMenuTrigger, useMenuNavigation } from "../lib/useMenuNavigation";
import { useImeSafeEnter } from "../lib/useImeSafeEnter";
import { orderQuickSwitchSessions, readManualSessionOrder, readSessionSortBy, SESSION_SORT_STORAGE_KEY, sortSessionList, writeManualSessionOrder, type SessionSortBy } from "../lib/session-order";
import { buildSidebarProjectGroups, listSidebarSessions, formatCompactRelativeAge, partitionPinnedSessions, readCollapsedGroups, resolveGroupVisibleItems, resolveSessionProjectLabel, resolveSidebarHeaderLabel, SIDEBAR_DEFAULT_VISIBLE_SESSIONS, writeCollapsedGroups, type SidebarProjectGroup } from "../lib/sidebar-projects";
import { useSpringIndicator } from "../lib/spring";
import type { WorktreeExitAction } from "../lib/worktree-exit";
import { useDesktopStore } from "../store/useDesktopStore";
import { NerdCoworkMeshIcon } from "./NerdChromeIcons";
import { EqChatIcon, EqCodeIcon, EqCustomizeIcon, EqIcon, EqNewProjectIcon, EqObservabilityIcon, EqTasksIcon } from "./EquaxisIcons";
import { clampPopoverPosition } from "./sidebar/menu-position";

const loadPaChrome = () => import("./pa/lazy-chrome");
const SidebarNodeBanner = React.lazy(() => loadPaChrome().then((m) => ({ default: m.SidebarNodeBanner })));
const RemoteSessionSidebarBody = React.lazy(() => loadPaChrome().then((m) => ({ default: m.RemoteSessionSidebarBody })));
const SidebarBackgroundTasksPanel = React.lazy(() => import("./sidebar/SidebarBackgroundTasksPanel").then((m) => ({ default: m.SidebarBackgroundTasksPanel })));
import { SidebarGroupLeadingIcon, SidebarPinnedSection } from "./sidebar/SidebarPinnedSection";
import { useSessionDrag } from "./sidebar/useSessionDrag";

const loadSessionMenus = () => import("./sidebar/SessionRowMenus");
const SessionViewMenu = React.lazy(() => loadSessionMenus().then(m => ({ default: m.SessionViewMenu })));
const SessionRowActionMenu = React.lazy(() => loadSessionMenus().then(m => ({ default: m.SessionRowActionMenu })));
const SessionTeleportPopover = React.lazy(() => loadSessionMenus().then(m => ({ default: m.SessionTeleportPopover })));
const ProjectGroupMenu = React.lazy(() => loadSessionMenus().then(m => ({ default: m.ProjectGroupMenu })));
const SessionDragOverlay = React.lazy(() => loadSessionMenus().then(m => ({ default: m.SessionDragOverlay })));
const WorktreeExitModal = React.lazy(() => import("./WorktreeExitModal").then(m => ({ default: m.WorktreeExitModal })));

type ActiveMenuState =
  | { kind: "view"; top: number; left: number }
  | { kind: "row"; session: DesktopSessionInfo; top: number; left: number }
  | { kind: "teleport"; session: DesktopSessionInfo; top: number; left: number }
  | { kind: "project"; group: SidebarProjectGroup; top: number; left: number };

type InlineEditState = { kind: "session" | "project"; key: string; path: string; initial: string; value: string };

const HIDE_ROW_META_CLS = "group-hover:hidden group-focus-within:hidden";
const HOVER_TEXT_CLS = "transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]";
const SURFACE_ICON_CLS = "text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]";
const SMALL_ICON_BTN_CLS = `flex h-5 w-5 items-center justify-center rounded ${SURFACE_ICON_CLS}`;
const TABULAR_MONO_CLS = "tabular-nums shrink-0 font-mono text-[10px]";
const ACTIVE_ROW_CLS = "eq-active-anchor bg-[var(--bg-active)] font-medium text-[var(--text-primary)]";
const SURFACE_BTN_CLS = "rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)]";
type StoreState = ReturnType<typeof useDesktopStore.getState>;
const getStore = () => useDesktopStore.getState();

/** 构造用于右键菜单视口边界裁剪的虚拟坐标矩形 */
function toPointRect(x: number, y: number): DOMRect {
  return { left: x, right: x, top: y, bottom: y, width: 0, height: 0, x, y, toJSON: () => ({}) } as DOMRect;
}

/** 桌面端左侧栏：整合模式切换、后台任务、多项目会话树与操作弹层 */
export const SessionSidebar: React.FC = () => {
  const locale = useDesktopStore((s) => s.locale);
  const shortcuts = useDesktopStore((s) => s.settings.shortcuts);
  const cwd = useDesktopStore((s) => s.cwd);
  const topMode = useDesktopStore((s) => s.topMode);
  const sidebarView = useDesktopStore((s) => s.sidebarView);
  const brandTheme = useDesktopStore((s) => s.brandTheme);
  const sessions = useDesktopStore((s) => s.sessions);
  const registeredProjects = useDesktopStore((s) => s.registeredProjects);
  const worktrees = useDesktopStore((s) => s.worktrees);
  const activeSessionId = useDesktopStore((s) => s.activeSessionId);
  const splitSessionId = useDesktopStore((s) => s.splitSessionId);
  const sessionMeta = useDesktopStore((s) => s.sessionMeta);
  const sessionFilter = useDesktopStore((s) => s.sessionFilter);
  const sessionGroupBy = useDesktopStore((s) => s.sessionGroupBy);
  const approvals = useDesktopStore((s) => s.approvals);
  const paActiveNodeId = useDesktopStore((s) => s.paActiveNodeId);
  const showPaBanner = useDesktopStore((s) => {
    if (s.paActiveNodeId !== "local") return true;
    const pa = s.paState;
    if (!pa) return false;
    if (pa.config.configured || pa.localStatus.nodeConnected || pa.localStatus.clientConnected || pa.fleet.connected) return true;
    const localId = pa.config.nodeId;
    return pa.fleet.nodes.some((n) => !localId || n.nodeId !== localId);
  });
  const backgroundTasks = useDesktopStore((s) => s.backgroundTasks);
  const swarmsById = useDesktopStore((s) => s.swarmsById);
  const hubDaemonManaged = useDesktopStore((s) => Boolean(s.settings.system.hubDaemonManaged));

  const t = useT(locale);
  const [sortBy, setSortBy] = useState<SessionSortBy>(readSessionSortBy);
  const [manualOrder, setManualOrder] = useState<string[]>(readManualSessionOrder);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>(readCollapsedGroups);
  const [expandedLongGroups, setExpandedLongGroups] = useState<Record<string, boolean>>({});
  const [showSearch, setShowSearch] = useState(false);
  const sessionSearchRef = useRef<HTMLInputElement>(null);
  useEffect(() => { if (showSearch) sessionSearchRef.current?.focus(); }, [showSearch]);
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);
  const setProjectModalOpen = useDesktopStore((s) => s.setProjectModalOpen);
  const [exitingSessionIds, setExitingSessionIds] = useState<string[]>([]);
  const [actionError, setActionError] = useState<string | null>(null);
  const [worktreeExitPrompt, setWorktreeExitPrompt] = useState<{
    action: WorktreeExitAction; session: DesktopSessionInfo; worktree: GitWorktreeInfo; worktrees: GitWorktreeInfo[];
  } | null>(null);
  const [activeMenu, setActiveMenu] = useState<ActiveMenuState | null>(null);
  const [inlineEdit, setInlineEdit] = useState<InlineEditState | null>(null);

  const exitingSessionsRef = useRef<Set<string>>(new Set());
  const menuBoxRef = useRef<HTMLDivElement>(null);
  useMenuNavigation(menuBoxRef, activeMenu?.kind === "project", () => setActiveMenu(null));
  const inlineInputRef = useRef<HTMLInputElement>(null);
  const inlineEditLockRef = useRef<string | null>(null);
  const inlineEditRef = useRef<InlineEditState | null>(null);
  inlineEditRef.current = inlineEdit;

  const reportActionError = useCallback((err: unknown) => {
    setActionError(err instanceof Error ? err.message : String(err));
  }, []);

  /** 统一执行异步操作并向侧边栏错误条暴露失败信息 */
  const runAction = useCallback(async (task: () => Promise<unknown>) => {
    setActionError(null);
    try { await task(); } catch (err) { reportActionError(err); }
  }, [reportActionError]);
  const runStore = useCallback(
    (task: (s: StoreState) => Promise<unknown>) => void runAction(() => task(getStore())),
    [runAction]
  );

  const modeBarRef = useRef<HTMLDivElement>(null);
  const modePillRef = useSpringIndicator<"chat" | "code">({
    containerRef: modeBarRef, activeKey: topMode, itemSelector: (id) => `[data-nav-mode="${id}"]`,
    axis: "x", brandTheme, enabled: sidebarView === "sessions", layoutDeps: [locale]
  });

  const sessionListRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const triggerRefresh = () => void getStore().refreshBackgroundTasks();
    triggerRefresh();
    if (typeof window === "undefined") return;
    window.addEventListener("equaxis:ws-reconnected", triggerRefresh);
    window.addEventListener("focus", triggerRefresh);
    return () => {
      window.removeEventListener("equaxis:ws-reconnected", triggerRefresh);
      window.removeEventListener("focus", triggerRefresh);
    };
  }, [cwd, hubDaemonManaged]);

  useEffect(() => {
    try { localStorage.setItem(SESSION_SORT_STORAGE_KEY, sortBy); } catch { /* catch-ok: 忽略无痕模式或 localStorage 存储配额异常 */ }
  }, [sortBy]);
  useEffect(() => { writeCollapsedGroups(collapsedGroups); }, [collapsedGroups]);

  // 全局点击外部与 Esc 统一收起当前弹出菜单
  useEffect(() => {
    if (!activeMenu) return;
    const triggerSelectorMap: Record<ActiveMenuState["kind"], string> = {
      view: '[data-testid="session-view-menu-btn"]',
      row: '[data-session-more-trigger="true"]',
      teleport: '[data-session-teleport-trigger="true"]',
      project: '[data-project-more-trigger="true"]'
    };
    const onDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!menuBoxRef.current?.contains(target) && !target?.closest(triggerSelectorMap[activeMenu.kind])) {
        setActiveMenu(null);
      }
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setActiveMenu(null); };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey); };
  }, [activeMenu]);

  useEffect(() => {
    if (inlineEdit?.key) {
      const frame = window.requestAnimationFrame(() => { inlineInputRef.current?.focus(); inlineInputRef.current?.select(); });
      return () => window.cancelAnimationFrame(frame);
    }
  }, [inlineEdit?.kind, inlineEdit?.key]);

  const getSessionTitle = (session: DesktopSessionInfo): string =>
    resolveSessionDisplayTitle(session, sessionMeta[session.id]?.customName);
  const isZhLocale = t.locale === "zh";
  const isChatMode = topMode === "chat";
  const effectiveGroupBy = isChatMode ? "recent" : sessionGroupBy;

  // 按当前模式与归档状态过滤并排序后的基础会话列表（搜索词交给 buildSidebarProjectGroups 统一匹配）
  const modeFiltered = useMemo(
    () => listSidebarSessions(sessions, sessionMeta, topMode, registeredProjects, worktrees),
    [sessions, sessionMeta, topMode, registeredProjects, worktrees]
  );
  const filteredSessions = useMemo(() => {
    const list = modeFiltered.filter((s) =>
      sessionFilter === "archived" ? Boolean(sessionMeta[s.id]?.archived) : !sessionMeta[s.id]?.archived
    );
    return sortSessionList(list, sessionMeta, sortBy, manualOrder);
  }, [modeFiltered, sessionMeta, sessionFilter, sortBy, manualOrder]);

  const quickSlotBySessionId = useMemo(() => {
    const map = new Map<string, number>();
    const normalSessions = modeFiltered.filter((s) => !isSwarmWorkerSession(s));
    orderQuickSwitchSessions(normalSessions, sessionMeta, sortBy, manualOrder).slice(0, 9).forEach((s, i) => map.set(s.id, i + 1));
    return map;
  }, [sessionMeta, modeFiltered, sortBy, manualOrder]);

  const securityApprovals = useMemo(
    () => approvals.filter((item) => !isAskUserApprovalItem(item)),
    [approvals]
  );

  const { pendingApprovalSessionIds, runningSessionIds } = useMemo(() => {
    const pendingIds = new Set<string>();
    const runningIds = new Set<string>();
    for (const item of backgroundTasks?.sessions ?? []) {
      const hasSecurityApproval =
        item.pendingApprovalCount > 0 &&
        ((item.pendingApprovals ?? []).length === 0 ||
          (item.pendingApprovals ?? []).some((a) => !isAskUserApprovalItem(a)));
      if (hasSecurityApproval) pendingIds.add(item.sessionId);
      if (item.isRunning) runningIds.add(item.sessionId);
    }
    for (const approval of backgroundTasks?.pendingApprovals ?? []) {
      if (approval.sessionId && !isAskUserApprovalItem(approval)) {
        pendingIds.add(approval.sessionId);
      }
    }
    for (const approval of securityApprovals) {
      const owner = approval.sessionId || activeSessionId;
      if (owner) pendingIds.add(owner);
    }
    return { pendingApprovalSessionIds: pendingIds, runningSessionIds: runningIds };
  }, [backgroundTasks, securityApprovals, activeSessionId]);
  const activeSwarmBySession = useMemo(() => collectActiveSwarmInfoBySession(swarmsById, sessions), [swarmsById, sessions]);

  const { pinnedSessions, regularSessions } = useMemo(
    () => partitionPinnedSessions({ sessions: filteredSessions, sessionMeta, searchQuery: query, registeredProjects }),
    [filteredSessions, sessionMeta, query, registeredProjects]
  );

  const projectGroups = useMemo(
    () => buildSidebarProjectGroups({
      registeredProjects, sessions: regularSessions, activeCwd: cwd, sessionGroupBy: effectiveGroupBy,
      isZh: isZhLocale, searchQuery: query, sessionMeta, pendingApprovalSessionIds, runningSessionIds
    }),
    [registeredProjects, regularSessions, cwd, effectiveGroupBy, isZhLocale, query, sessionMeta, pendingApprovalSessionIds, runningSessionIds]
  );

  const projectGroupCount = useMemo(() => projectGroups.filter((g) => g.kind === "project").length, [projectGroups]);
  const activeProjectGroupKey = useMemo(() => projectGroups.find((g) => g.kind === "project" && g.isActiveProject)?.key ?? "", [projectGroups]);
  const prevActiveProjectKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!activeProjectGroupKey) return;
    const prevKey = prevActiveProjectKeyRef.current;
    prevActiveProjectKeyRef.current = activeProjectGroupKey;
    if (prevKey !== null && prevKey !== activeProjectGroupKey) {
      setCollapsedGroups((prev) => (prev[activeProjectGroupKey] ? { ...prev, [activeProjectGroupKey]: false } : prev));
    }
  }, [activeProjectGroupKey]);
  const recentTotalCount = pinnedSessions.length + (projectGroups[0]?.totalCount ?? 0);
  const collapsibleGroupKeys = useMemo(() => {
    const keys = projectGroups.map((g) => g.key);
    if (pinnedSessions.length > 0) keys.unshift("__pinned__");
    return keys;
  }, [projectGroups, pinnedSessions.length]);
  const allCollapsed = collapsibleGroupKeys.length > 0 && collapsibleGroupKeys.every((key) => Boolean(collapsedGroups[key]));
  const currentOrderedIds = useMemo(
    () => [...pinnedSessions, ...regularSessions].map((s) => s.id),
    [pinnedSessions, regularSessions]
  );
  const applyManualOrder = useCallback((nextOrder: string[]) => {
    setManualOrder(nextOrder);
    writeManualSessionOrder(nextOrder);
    setSortBy("manual");
  }, []);
  const { sessionDrag, startPendingSessionDrag, suppressClickRef } = useSessionDrag({
    listRootRef: sessionListRef,
    sessionMeta,
    currentOrderedIds,
    applyManualOrder,
    onExpandProjectKey: (groupKey) => setCollapsedGroups((prev) => (prev[groupKey] ? { ...prev, [groupKey]: false } : prev)),
    runAction
  });

  const handleCreateSessionTask = async (task: () => Promise<unknown>) => {
    if (creating) return;
    setCreating(true);
    try { await runAction(task); } finally { setCreating(false); }
  };
  const toggleSearch = () => setShowSearch((prev) => { if (prev) setQuery(""); return !prev; });
  const openHistory = () => getStore().openSettingsAt("unassigned");
  const handleNewSession = (targetCwd?: string) =>
    handleCreateSessionTask(() => getStore().createSession(targetCwd ? { cwd: targetCwd } : undefined));
  const handleCreateUnassignedSession = () =>
    handleCreateSessionTask(() => getStore().createUnassignedSession());
  const toggleGroupCollapsed = (groupKey: string) =>
    setCollapsedGroups((prev) => ({ ...prev, [groupKey]: !prev[groupKey] }));

  const handleToggleCollapseAll = () => {
    if (allCollapsed) { setCollapsedGroups({}); return; }
    const next: Record<string, boolean> = { ...collapsedGroups };
    for (const key of collapsibleGroupKeys) next[key] = true;
    setCollapsedGroups(next);
  };

  const startInlineEdit = (kind: InlineEditState["kind"], key: string, path: string, initial: string) => {
    inlineImeHandlers.reset();
    inlineEditLockRef.current = `${kind}:${key}`;
    setInlineEdit({ kind, key, path, initial, value: initial });
  };
  const cancelInlineEdit = () => {
    inlineEditLockRef.current = null;
    setInlineEdit(null);
  };
  const commitInlineEdit = async (expectedKind: InlineEditState["kind"], expectedKey: string) => {
    if (!inlineEdit || inlineEditLockRef.current !== `${expectedKind}:${expectedKey}`) return;
    inlineEditLockRef.current = null;
    const { kind, key, path, initial, value } = inlineEdit;
    const trimmed = value.trim();
    setInlineEdit(null);
    if (kind === "project") {
      if (!path || !trimmed || trimmed === initial) return;
      runStore((s) => s.updateProject(path, { name: trimmed }));
      return;
    }
    if (!trimmed || trimmed === initial) return;
    runStore((s) => s.renameSession(key, trimmed));
  };

  const inlineImeHandlers = useImeSafeEnter<HTMLInputElement>({
    allowShiftEnter: false, stopPropagation: true,
    onEnter: () => { const cur = inlineEditRef.current; if (cur) void commitInlineEdit(cur.kind, cur.key); },
    onEscape: cancelInlineEdit,
    onBlur: () => { const cur = inlineEditRef.current; if (cur) void commitInlineEdit(cur.kind, cur.key); }
  });

  const handleSessionExit = async (action: WorktreeExitAction, session: DesktopSessionInfo) => {
    if (exitingSessionsRef.current.has(session.id)) return;
    exitingSessionsRef.current.add(session.id);
    setActionError(null);
    setExitingSessionIds((prev) => (prev.includes(session.id) ? prev : [...prev, session.id]));
    try {
      const { performSessionExitFlow } = await loadSessionMenus();
      await performSessionExitFlow({ action, session, onPromptDirty: setWorktreeExitPrompt });
    } catch (err) {
      reportActionError(err);
    } finally {
      exitingSessionsRef.current.delete(session.id);
      setExitingSessionIds((prev) => prev.filter((id) => id !== session.id));
    }
  };

  const isDefaultView =
    sessionGroupBy === "project" && sortBy === "updated" && sessionFilter === "active" &&
    !showSearch && query === "" && Object.values(collapsedGroups).every((v) => !v);

  const renderInlineInput = (_kind: InlineEditState["kind"], _key: string, testId?: string, sizeClass = "h-6 text-[12px]") => (
    <input
      ref={inlineInputRef} data-testid={testId} value={inlineEdit?.value ?? ""}
      onChange={(e) => setInlineEdit((p) => (p ? { ...p, value: e.target.value } : null))}
      onClick={(e) => e.stopPropagation()} onBlur={inlineImeHandlers.onBlur}
      onKeyDown={inlineImeHandlers.onKeyDown}
      className={`${sizeClass} min-w-0 flex-1 rounded border border-[var(--accent-primary)] bg-[var(--bg-input)] px-1.5 text-[var(--text-primary)] outline-none`}
    />
  );

  /** 渲染单条会话行（支持水银悬停背板、跨区拖拽、紧凑时长、置顶取消及行内重命名） */
  const renderSessionRow = (
    session: DesktopSessionInfo,
    opts?: { inPinnedSection?: boolean; isFirstInSection?: boolean; projectPath?: string }
  ) => {
    const inPinnedSection = Boolean(opts?.inPinnedSection);
    const isBeingDragged = Boolean(sessionDrag?.active && sessionDrag.session.id === session.id);
    const isPinned = Boolean(sessionMeta[session.id]?.pinned);
    const isExiting = exitingSessionIds.includes(session.id);
    const isActive = sidebarView === "sessions" && session.id === activeSessionId;
    const isSplit = session.id === splitSessionId;
    const title = getSessionTitle(session);
    const isEditing = inlineEdit?.kind === "session" && inlineEdit.key === session.id;
    const contextMenu = contextMenuTrigger(isEditing ? undefined : ({ clientX, clientY }) => {
      setActiveMenu({ kind: "row", session, ...clampPopoverPosition(toPointRect(clientX, clientY), 196, 315, false) });
    });
    const isRowMenuOpen = activeMenu?.kind === "row" && activeMenu.session.id === session.id;
    const isTeleportOpen = activeMenu?.kind === "teleport" && activeMenu.session.id === session.id;
    const quickSlot = sessionFilter === "archived" ? undefined : quickSlotBySessionId.get(session.id);
    const projectLabel = resolveSessionProjectLabel(session.cwd, registeredProjects, t);
    const baseTooltip = inPinnedSection && projectLabel ? `${title} · ${projectLabel}` : title;
    const rowTooltip = quickSlot ? `${baseTooltip} (${formatShortcutForDisplay(`Mod+Alt+${quickSlot}`)})` : baseTooltip;
    const projectPill =
      !isChatMode && !inPinnedSection && (effectiveGroupBy === "recent" || effectiveGroupBy === "environment" || effectiveGroupBy === "status")
        ? projectLabel
        : "";
    const ageLabel = formatCompactRelativeAge(session.updatedAt);
    const swarmInfo = activeSwarmBySession.get(session.id);
    const swarmTitle = swarmInfo ? t("sx.sidebar.swarmRunningTitle", { count: swarmInfo.workingCount }) : undefined;
    const hasRowMenuOpen = isRowMenuOpen || isTeleportOpen;
    const rowStateClass = isActive
      ? ACTIVE_ROW_CLS
      : isSplit ? "bg-[var(--status-warn-soft)] font-medium text-[var(--text-primary)]" : `text-[var(--text-secondary)] ${HOVER_TEXT_CLS} focus-visible:bg-[var(--bg-hover)]`;
    const selectThis = (split: boolean) =>
      void getStore().selectSession(session, split ? { split: true } : undefined).catch(reportActionError);

    return (
      <div
        {...contextMenu}
        key={session.id} data-testid={`session-row-${session.id}`} role="button" tabIndex={0} title={rowTooltip}
        draggable={false}
        onDragStart={(e) => e.preventDefault()}
        data-session-drop-row={session.id}
        data-session-in-pinned={inPinnedSection ? "true" : undefined}
        data-session-first-in-section={opts?.isFirstInSection ? "true" : undefined}
        data-session-project-path={opts?.projectPath || undefined}
        onPointerDown={(e) => {
          if (e.button !== 0 || isEditing) return;
          const target = e.target as HTMLElement | null;
          if (target?.closest("button, a, input, select, [role='menuitem']")) return;
          e.preventDefault();
          startPendingSessionDrag(session, title, e.clientX, e.clientY, e.currentTarget.getBoundingClientRect());
        }}
        onClick={(e) => {
          if (suppressClickRef.current) return;
          if (!isEditing) selectThis(e.ctrlKey || e.metaKey);
        }}
        onKeyDown={(e) => {
          contextMenu.onKeyDown?.(e);
          if (e.target !== e.currentTarget || e.defaultPrevented || isEditing) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            selectThis(e.ctrlKey || e.metaKey);
          }
        }}
        className={`group relative z-10 flex h-8 touch-none cursor-pointer items-center justify-between gap-1.5 rounded-md px-2.5 text-[13.5px] transition-all active:scale-[0.985] ${isExiting ? "pointer-events-none opacity-55" : isBeingDragged ? "opacity-35" : ""} ${rowStateClass}`}
      >
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {(session.isRunning || swarmInfo) && (
            <span data-testid={`session-running-dot-${session.id}`} title={session.isRunning ? t("sessionRunning") : swarmTitle} className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-[var(--accent-primary)]" />
          )}
          {isEditing ? renderInlineInput("session", session.id, undefined, "h-6 text-[12px]") : <span className="truncate">{title}</span>}
        </div>
        {!isEditing && (
          <div className="flex shrink-0 items-center gap-0.5">
            {projectPill && !hasRowMenuOpen && (
              <span data-testid={`session-project-pill-${session.id}`} title={session.cwd || projectPill} className={`max-w-[56px] shrink-0 truncate rounded bg-[var(--bg-canvas)]/80 px-1.5 py-0.5 text-[10px] text-[var(--text-muted)] ${HIDE_ROW_META_CLS}`}>{projectPill}</span>
            )}
            {isExiting && <span className="mr-1 rounded bg-[var(--status-danger-soft)] px-1 py-0.5 text-[10px] font-medium text-[var(--status-danger)]">{t("sx.sidebar.deleting")}</span>}
            {isSplit && <SplitSquareHorizontal className="h-3 w-3 text-[var(--status-warn)]" />}
            {swarmInfo && !hasRowMenuOpen && (
              <span data-testid={`session-swarm-badge-${session.id}`} title={swarmTitle} className={`${TABULAR_MONO_CLS} rounded bg-[var(--accent-soft)] px-1 py-0.5 font-medium text-[var(--accent-primary)] ${HIDE_ROW_META_CLS}`}>{t("sx.sidebar.swarmWorkingBadge", { count: swarmInfo.workingCount })}</span>
            )}
            {ageLabel && !hasRowMenuOpen && (
              <span title={session.updatedAt} className={`tabular-nums shrink-0 px-0.5 text-[11px] text-[var(--text-muted)] ${HIDE_ROW_META_CLS}`}>
                {ageLabel}
              </span>
            )}
            {isPinned && !inPinnedSection && !hasRowMenuOpen && <Pin className={`h-2.5 w-2.5 text-[var(--accent-primary)] ${HIDE_ROW_META_CLS}`} />}
            <div className={hasRowMenuOpen ? "flex items-center gap-0.5" : "hidden items-center gap-0.5 group-hover:flex group-focus-within:flex"}>
              {inPinnedSection && (
                <button
                  type="button"
                  data-testid={`session-unpin-btn-${session.id}`}
                  aria-label={t("sx.sidebar.unpinSessionAria")}
                  title={t("sx.sidebar.unpinSessionAria")}
                  onClick={(e) => {
                    e.stopPropagation();
                    runStore((s) => s.pinSession(session.id));
                  }}
                  className="flex h-5.5 w-5.5 items-center justify-center rounded-md text-[var(--accent-primary)] hover:bg-[var(--bg-surface)]"
                >
                  <Pin className="h-3 w-3" />
                </button>
              )}
              <button
                type="button" data-session-more-trigger="true" aria-haspopup="menu" aria-expanded={isRowMenuOpen} data-testid={`session-more-btn-${session.id}`} aria-label={t("a11y.moreActions")} title={t("a11y.moreActions")}
                onClick={(e) => { e.stopPropagation(); setActiveMenu(isRowMenuOpen ? null : { kind: "row", session, ...clampPopoverPosition(e.currentTarget.getBoundingClientRect(), 196, 300, true) }); }}
                className={`flex h-5.5 w-5.5 items-center justify-center rounded-md transition-colors hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)] ${isRowMenuOpen ? "bg-[var(--bg-surface)] text-[var(--text-primary)]" : "text-[var(--text-muted)]"}`}
              ><EqIcon name="more-horizontal" size={14} className="h-3.5 w-3.5" /></button>
            </div>
          </div>
        )}
      </div>
    );
  };

  return (
    <aside className="flex h-full w-full flex-col overflow-hidden border-r border-[var(--border-subtle)] bg-[var(--bg-sidebar)] select-none">
      {/* 顶部工作模式切换栏（同心物理弹簧胶囊） */}
      <div className="border-b border-[var(--border-subtle)] px-2.5 pt-2.5 pb-2">
        <div ref={modeBarRef} role="tablist" aria-label={t("sx.sidebar.workspaceModeAria")} className="relative grid grid-cols-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-[3px]">
          <div ref={modePillRef} aria-hidden="true" className="eq-spring-pill pointer-events-none absolute top-[3px] bottom-[3px] left-0 rounded-md opacity-0 transition-opacity duration-150" />
          {([{ id: "chat" as const, labelKey: "navChat" as const, icon: EqChatIcon }, { id: "code" as const, labelKey: "navCode" as const, icon: EqCodeIcon }] as const).map(({ id, labelKey, icon: Icon }) => {
            const active = sidebarView === "sessions" && topMode === id;
            return (
              <button
                key={id} type="button" role="tab" data-nav-mode={id} aria-selected={active}
                onClick={() => getStore().setTopMode(id)}
                className={`relative z-10 flex h-7 items-center justify-center gap-1.5 rounded-md text-[13px] font-medium transition-colors active:scale-[0.96] ${active ? "font-semibold text-[var(--text-primary)]" : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"}`}
              >
                <Icon size={16} active={active} className={`h-4 w-4 ${active ? "text-[var(--text-primary)]" : "text-[var(--text-secondary)]"}`} />
                <span>{t(labelKey)}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* PA 远程节点状态横幅（仅在已配置/有远程节点或切到远程机时按需挂载） */}
      {showPaBanner && (
        <React.Suspense fallback={null}><SidebarNodeBanner /></React.Suspense>
      )}
      {paActiveNodeId !== "local" ? (
        <React.Suspense fallback={null}><RemoteSessionSidebarBody /></React.Suspense>
      ) : (
        <>
      {/* 顶部主操作区：新建会话、新建/打开项目及功能导航 */}
      <div className="space-y-1 border-b border-[var(--border-subtle)] p-2.5">
        <div className="flex items-center gap-1.5">
          <button type="button" data-testid="sidebar-new-session-btn" onClick={() => void handleNewSession()} disabled={creating} className={`flex h-9 min-w-0 flex-1 items-center justify-between ${SURFACE_BTN_CLS} px-2.5 text-[14px] font-medium text-[var(--text-primary)] transition-all hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)] active:scale-[0.985] disabled:opacity-60`}>
            <span className="flex items-center gap-2 truncate">
              <span className="flex h-4.5 w-4.5 shrink-0 items-center justify-center rounded-md bg-[var(--accent-soft)] text-[var(--accent-primary)]"><Plus className="h-3.5 w-3.5 stroke-2" /></span>
              <span className="truncate">{t("newSession")}</span>
            </span>
            {formatShortcutForDisplay(shortcuts.newSession) && (
              <kbd className="rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">{formatShortcutForDisplay(shortcuts.newSession)}</kbd>
            )}
          </button>
          {!isChatMode && (
            <button type="button" data-testid="sidebar-new-project-btn" title={t("sx.sidebar.newOrOpenProject")} aria-label={t("sx.sidebar.newOrOpenProject")} onClick={() => setProjectModalOpen(true)} className={`flex h-9 w-9 shrink-0 items-center justify-center ${SURFACE_BTN_CLS} text-[var(--text-secondary)] transition-all hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] active:scale-[0.96]`}>
              <EqNewProjectIcon size={16} className="h-4 w-4" />
            </button>
          )}
        </div>

        <div className="space-y-0.5 pt-1">
          {[
            ...(COWORK_ENABLED
              ? [{ id: "cowork" as const, labelKey: "navCowork" as const, icon: NerdCoworkMeshIcon, count: securityApprovals.length, warn: true }]
              : []),
            { id: "scheduled" as const, labelKey: "vm.center.title" as const, icon: EqTasksIcon, count: pendingApprovalSessionIds.size || runningSessionIds.size, warn: pendingApprovalSessionIds.size > 0 },
            { id: "observability" as const, labelKey: "navObservability" as const, icon: EqObservabilityIcon, count: 0, warn: false },
            { id: "customize" as const, labelKey: "navCustomize" as const, icon: EqCustomizeIcon, count: 0, warn: false }
          ].map(({ id, labelKey, icon: Icon, count, warn }) => {
            const active = sidebarView === id;
            return (
              <button key={id} type="button" data-testid={`sidebar-nav-${id}`} onClick={() => getStore().setSidebarView(active ? "sessions" : id, "sessions")} className={`flex h-9 w-full items-center justify-between rounded-md px-2.5 text-[14px] transition-all active:scale-[0.985] ${active ? ACTIVE_ROW_CLS : "text-[var(--text-primary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"}`}>
                <span className="flex items-center gap-2">
                  <Icon size={16} active={active} className={`h-4 w-4 ${active ? "text-[var(--text-primary)]" : "text-[var(--text-secondary)]"}`} />
                  <span>{t(labelKey)}</span>
                </span>
                {count > 0 && <span className={`tabular-nums rounded-full px-1.5 py-0.5 font-mono text-[10px] ${warn ? "bg-[var(--status-warn-soft)] font-medium text-[var(--status-warn)]" : "bg-[var(--bg-surface)] text-[var(--text-muted)]"}`}>{count}</span>}
              </button>
            );
          })}
        </div>
      </div>

      {/* 后台托管任务与跨会话快捷审批 */}
      {(hubDaemonManaged || Boolean(backgroundTasks && (backgroundTasks.sessions.length > 0 || backgroundTasks.pendingApprovals.length > 0))) && (
        <React.Suspense fallback={null}>
          <SidebarBackgroundTasksPanel
            backgroundTasks={backgroundTasks}
            hubDaemonManaged={hubDaemonManaged}
            sessions={sessions}
            cwd={cwd}
            locale={locale}
            getSessionTitle={getSessionTitle}
            runAction={runAction}
          />
        </React.Suspense>
      )}

      {/* 按需展开的搜索栏 */}
      {showSearch && (
        <div className="border-b border-[var(--border-subtle)] px-2.5 py-1.5">
          <div className="relative flex items-center">
            <EqIcon name="search" size={12} className="pointer-events-none absolute left-2 h-3 w-3 text-[var(--text-muted)]" />
            <input
              value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t("filterSessionsPlaceholder")} ref={sessionSearchRef} aria-label={t("filterSessionsPlaceholder")}
              onKeyDown={(e) => {
                if (e.key === "Escape" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                  e.preventDefault(); e.stopPropagation(); setQuery(""); setShowSearch(false);
                }
              }}
              className="h-7 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-input)] pr-6 pl-6.5 text-[11.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
            />
            <button type="button" onClick={() => { setQuery(""); setShowSearch(false); }} aria-label={t("sx.sidebar.closeSearchAria")} className="absolute right-1.5 rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"><X className="h-3 w-3" /></button>
          </div>
        </div>
      )}

      {/* 「项目与会话」统一标题栏 */}
      <div data-testid="sidebar-projects-header" aria-label={t("sx.sidebar.projectsHeaderAria")} className="flex items-center justify-between gap-1 border-b border-[var(--border-subtle)]/70 px-2.5 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-[12px] font-semibold tracking-wide text-[var(--text-muted)]">
            {resolveSidebarHeaderLabel({ isChatMode, sessionGroupBy: effectiveGroupBy, recentTotalCount, projectGroupCount, groupCount: projectGroups.length, t })}
          </span>
          {effectiveGroupBy !== "recent" && collapsibleGroupKeys.length > 0 && (
            <button type="button" data-testid="sidebar-collapse-all-btn" onClick={handleToggleCollapseAll} title={allCollapsed ? t("sx.sidebar.expandAllTitle") : t("sx.sidebar.collapseAllTitle")} className={`flex h-5 shrink-0 items-center gap-0.5 rounded px-1 text-[11.5px] text-[var(--text-muted)] ${HOVER_TEXT_CLS}`}>
              {allCollapsed ? <ChevronsUpDown className="h-3 w-3" /> : <ChevronsDownUp className="h-3 w-3" />}
              <span>{allCollapsed ? t("sx.sidebar.expandAllBtn") : t("sx.sidebar.collapseAllBtn")}</span>
            </button>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <button type="button" data-testid="sidebar-search-toggle-btn" aria-pressed={showSearch} aria-label={t("a11y.searchSessionsProjects")} title={t("a11y.searchSessionsProjects")} onClick={toggleSearch} className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors ${showSearch || query.trim() ? "bg-[var(--bg-elevated)] text-[var(--accent-primary)]" : `text-[var(--text-muted)] ${HOVER_TEXT_CLS}`}`}><EqIcon name="search" size={14} className="h-3.5 w-3.5" /></button>
          <button type="button" data-testid="session-view-menu-btn" aria-haspopup="menu" aria-expanded={activeMenu?.kind === "view"} aria-label={t("a11y.viewFilterOptions")} title={t("a11y.viewFilterOptions")} onClick={(e) => setActiveMenu(activeMenu?.kind === "view" ? null : { kind: "view", ...clampPopoverPosition(e.currentTarget.getBoundingClientRect(), 232, 316, true) })} className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors ${activeMenu?.kind === "view" || sessionFilter === "archived" || (!isChatMode && sessionGroupBy !== "project") ? "bg-[var(--bg-elevated)] text-[var(--text-primary)]" : `text-[var(--text-muted)] ${HOVER_TEXT_CLS}`}`}><ListFilter className="h-3.5 w-3.5" /></button>
          <button type="button" data-testid="session-quick-new-btn" disabled={creating} aria-label={t("newSession")} title={t("newSession")} onClick={() => void handleNewSession()} className={`flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] ${HOVER_TEXT_CLS} disabled:opacity-50`}><Plus className="h-3.5 w-3.5" /></button>
        </div>
      </div>

      {actionError && (
        <div data-testid="sidebar-action-error" role="alert" className="mx-2 mt-2 flex max-h-28 shrink-0 items-start overflow-y-auto gap-1.5 rounded-lg border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-2.5 py-1.5 text-[11px] text-[var(--status-danger)]">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span className="min-w-0 flex-1 break-all">{actionError}</span>
          <button type="button" onClick={() => setActionError(null)} aria-label={t("sx.sidebar.dismissErrorAria")} className="shrink-0 rounded p-0.5 hover:bg-[var(--status-danger)]/15"><X className="h-3 w-3" /></button>
        </div>
      )}

      {/* 多项目会话树 */}
      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
        <div ref={sessionListRef} className="relative">
          {pinnedSessions.length === 0 && projectGroups.length === 0 ? (
            <div className="relative z-10 space-y-2 px-2.5 py-6 text-center text-[12px] text-[var(--text-muted)]">
              <p>{t(!isChatMode && !query && !registeredProjects.length ? "sx.sidebar.noProjects" : "noSessionsFiltered")}</p>
              {!isChatMode && !query && !registeredProjects.length && (
                <button type="button" data-testid="sidebar-open-first-project" onClick={() => setProjectModalOpen(true)}
                  className={`mx-auto flex items-center gap-1.5 ${SURFACE_BTN_CLS} px-3 py-1.5 text-[var(--text-primary)] hover:bg-[var(--bg-hover)]`}>
                  <EqNewProjectIcon size={14} active className="h-3.5 w-3.5" />
                  {t("sx.sidebar.newOrOpenProject")}
                </button>
              )}
              <button type="button" data-testid="sidebar-open-history" onClick={openHistory}
                className="rounded-md px-2 py-1 text-[var(--accent-primary)] hover:bg-[var(--accent-soft)]">
                {t("sx.sidebar.allHistory")}
              </button>
            </div>
          ) : (
            <div className="space-y-2.5">
              <SidebarPinnedSection
                pinnedSessions={pinnedSessions}
                hasProjectGroups={projectGroups.length > 0}
                showProjectsListLabel={!isChatMode && effectiveGroupBy === "project"}
                collapsed={Boolean(collapsedGroups.__pinned__)}
                isDraggingSession={Boolean(sessionDrag?.active)}
                isPinnedDropActive={Boolean(sessionDrag?.active && sessionDrag.target?.kind === "pinned")}
                locale={locale}
                onToggleCollapsed={() => toggleGroupCollapsed("__pinned__")}
                renderSessionRow={renderSessionRow}
              />

              {projectGroups.map((group) => {
                const isAllMode = group.kind === "all";
                const isProject = group.kind === "project";
                const isUnassigned = group.kind === "unassigned";
                if (!isProject && !isAllMode && group.items.length === 0) return null;
                const headerCount = group.totalCount;
                const isCollapsed = !isAllMode && !query.trim() && Boolean(collapsedGroups[group.key]);
                const isEditingProj = isProject && inlineEdit?.kind === "project" && inlineEdit.key === group.key;
                const isProjMenuOpen = activeMenu?.kind === "project" && activeMenu.group.key === group.key;
                const isLongExpanded = Boolean(expandedLongGroups[group.key]);
                const collapseGroupTotal = isProject ? projectGroupCount : projectGroups.length;
                const { visibleItems, hiddenCount } = resolveGroupVisibleItems(group, isLongExpanded, Boolean(query.trim()), collapseGroupTotal, activeSessionId);
                const showExpandToggle = !query.trim() && (hiddenCount > 0 || (isLongExpanded && collapseGroupTotal > 1 && group.items.length > SIDEBAR_DEFAULT_VISIBLE_SESSIONS));
                const isProjectDropActive = Boolean(sessionDrag?.active && sessionDrag.target?.kind === "project" && sessionDrag.target.projectKey === group.key);
                return (
                  <div
                    key={group.key} data-testid={isProject ? `project-group-${group.key}` : `session-group-${group.key}`}
                    data-session-drop-project-group={isProject ? group.path : undefined} data-session-drop-project-key={group.key}
                    data-session-drop-project-label={group.label} data-session-drop-first-id={group.items[0]?.id}
                    className="space-y-0.5"
                  >
                    {!isAllMode && (
                      <div
                        data-testid={`project-header-${group.key}`} data-session-drop-project-header={isProject ? "true" : undefined}
                        data-session-drop-project={isProject ? group.path : undefined} data-session-drop-project-key={group.key}
                        data-session-drop-project-label={group.label} data-session-drop-first-id={group.items[0]?.id}
                        role="group"
                        aria-label={group.label}
                        {...contextMenuTrigger(isProject && !isEditingProj ? ({ clientX, clientY }) => {
                          setActiveMenu({ kind: "project", group, ...clampPopoverPosition(toPointRect(clientX, clientY), 212, 260, false) });
                        } : undefined)}
                        className={`group/proj relative z-10 flex h-7 items-center justify-between gap-1 rounded-md px-1.5 text-[13px] transition-colors ${isProjectDropActive ? "bg-[var(--accent-soft)] text-[var(--accent-primary)] ring-1 ring-[var(--accent-primary)]/50" : group.isActiveProject ? "bg-[var(--bg-hover)]/65 text-[var(--text-primary)]" : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]/50 hover:text-[var(--text-primary)]"}`}
                      >
                        <div className="flex min-w-0 flex-1 items-center gap-1">
                          <button type="button" onClick={() => toggleGroupCollapsed(group.key)} aria-expanded={!isCollapsed} aria-label={isCollapsed ? t("sx.sidebar.expandGroupAria") : t("sx.sidebar.collapseGroupAria")} className={`shrink-0 ${SMALL_ICON_BTN_CLS}`}>
                            {isCollapsed ? <ChevronRight className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                          </button>
                          <SidebarGroupLeadingIcon group={group} activeProjectTitle={t("sx.sidebar.activeProjectTitle")} />
                          {isEditingProj ? (
                            renderInlineInput("project", group.key, `project-rename-input-${group.key}`, "h-5.5 text-[11.5px]")
                          ) : (
                            <button
                              type="button" title={group.path || group.label}
                              onClick={() => {
                                if (isProject && !group.isActiveProject && group.path) runStore((s) => s.switchWorkspace(group.path));
                                else toggleGroupCollapsed(group.key);
                              }}
                              className={`min-w-0 flex-1 truncate text-left font-medium ${group.isActiveProject ? "text-[var(--text-primary)]" : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"}`}
                            >{group.label}</button>
                          )}
                        </div>

                        {!isEditingProj && (
                          <div className="flex shrink-0 items-center gap-1">
                            {group.pinned && <Pin className="h-2.5 w-2.5 shrink-0 text-[var(--accent-primary)]" aria-label={t("sx.sidebar.pinnedAria")} />}
                            {group.runningCount > 0 && (
                              <span data-testid={`project-running-badge-${group.key}`} title={t("sx.sidebar.projectRunningTitle", { count: group.runningCount })} className={`inline-flex items-center gap-1 rounded-full bg-[var(--status-ok-soft)] px-1.5 py-0.5 font-medium text-[var(--status-ok)] ${TABULAR_MONO_CLS}`}>
                                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--status-ok)]" />
                                {group.runningCount}
                              </span>
                            )}
                            <span className={`rounded-full bg-[var(--bg-canvas)]/75 px-1.5 py-0.5 text-[var(--text-muted)] ${TABULAR_MONO_CLS}`}>{headerCount}</span>
                            {isProject ? (
                              <div className={`flex items-center gap-0.5 transition-opacity ${group.isActiveProject || isProjMenuOpen ? "opacity-100" : "opacity-60 group-hover/proj:opacity-100 group-focus-within/proj:opacity-100"}`}>
                                <button type="button" data-testid={`project-new-session-btn-${group.key}`} disabled={creating} aria-label={t("a11y.newSessionInProject")} title={t("a11y.newSessionInProject")} onClick={(e) => { e.stopPropagation(); void handleNewSession(group.path); }} className={`${SMALL_ICON_BTN_CLS} disabled:opacity-45`}><Plus className="h-3 w-3" /></button>
                                <button type="button" data-project-more-trigger="true" aria-haspopup="menu" aria-expanded={isProjMenuOpen} data-testid={`project-more-btn-${group.key}`} aria-label={t("a11y.projectActions")} title={t("a11y.projectActions")} onClick={(e) => { e.stopPropagation(); setActiveMenu(isProjMenuOpen ? null : { kind: "project", group, ...clampPopoverPosition(e.currentTarget.getBoundingClientRect(), 212, 260, true) }); }} className={SMALL_ICON_BTN_CLS}><EqIcon name="more-horizontal" size={12} className="h-3 w-3" /></button>
                              </div>
                            ) : isUnassigned ? (
                              <button type="button" data-testid="unassigned-new-session-btn" disabled={creating} aria-label={t("a11y.newScratchSession")} title={t("a11y.newScratchSession")} onClick={(e) => { e.stopPropagation(); void handleCreateUnassignedSession(); }} className={`${SMALL_ICON_BTN_CLS} opacity-65 transition-opacity group-hover/proj:opacity-100 disabled:opacity-45`}><Plus className="h-3 w-3" /></button>
                            ) : null}
                          </div>
                        )}
                      </div>
                    )}

                    {(!isCollapsed || isAllMode) && (
                      <>
                        {group.items.length === 0 ? (
                          isProject ? (
                            <button type="button" data-testid={`project-empty-new-btn-${group.key}`} disabled={creating} onClick={() => void handleNewSession(group.path)} className="relative z-10 flex h-7 w-full items-center gap-1.5 rounded-md px-3 text-left text-[11.5px] text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--accent-primary)] disabled:opacity-50">
                              <Plus className="h-3 w-3 shrink-0" />
                              <span>{t("sx.sidebar.emptyProjectNew")}</span>
                            </button>
                          ) : (
                            <div className="relative z-10 px-2.5 py-4 text-center text-[11.5px] text-[var(--text-muted)]">
                              {sessions.length === 0 ? t("noSessions") : t("noSessionsFiltered")}
                            </div>
                          )
                        ) : (
                          <>
                            {visibleItems.map((s, idx) => renderSessionRow(s, { isFirstInSection: idx === 0, projectPath: isProject ? group.path : undefined }))}
                            {showExpandToggle && (
                              <button type="button" data-testid={`project-expand-btn-${group.key}`} onClick={() => setExpandedLongGroups((prev) => ({ ...prev, [group.key]: !prev[group.key] }))} className={`relative z-10 flex h-7 w-full items-center gap-1.5 rounded-md px-2.5 text-[11px] font-medium text-[var(--text-muted)] ${HOVER_TEXT_CLS}`}>
                                <ChevronDown className={`h-3 w-3 shrink-0 transition-transform ${isLongExpanded ? "rotate-180" : ""}`} />
                                <span>{hiddenCount > 0 ? t("sx.sidebar.expandMoreSessions", { count: hiddenCount }) : t("sx.sidebar.collapseExtraSessions")}</span>
                              </button>
                            )}
                          </>
                        )}
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Portal 弹层：视图筛选、单行会话操作、跨端 Teleport 与项目操作菜单 */}
      <React.Suspense fallback={null}>
        {activeMenu?.kind === "view" && (
          <SessionViewMenu pos={activeMenu} isZh={isZhLocale} menuRef={menuBoxRef} sessionGroupBy={sessionGroupBy} onChangeGroupBy={(g) => getStore().setSessionGroupBy(g)} sortBy={sortBy} onChangeSortBy={setSortBy} sessionFilter={sessionFilter} onChangeFilter={(f) => getStore().setSessionFilter(f)} showSearch={showSearch} onToggleSearch={toggleSearch} isDefaultView={isDefaultView} onResetDefaults={() => { const store = getStore(); store.setSessionGroupBy("project"); setSortBy("updated"); store.setSessionFilter("active"); setShowSearch(false); setQuery(""); setCollapsedGroups({}); setExpandedLongGroups({}); }} onViewAll={() => { setCollapsedGroups({}); getStore().setSessionFilter("active"); setQuery(""); }} onOpenHistory={openHistory} hideGroupBy={isChatMode} onClose={() => setActiveMenu(null)} />
        )}
        {activeMenu?.kind === "row" && (
          <SessionRowActionMenu session={activeMenu.session} pos={activeMenu} locale={locale} isPinned={Boolean(sessionMeta[activeMenu.session.id]?.pinned)} isArchived={Boolean(sessionMeta[activeMenu.session.id]?.archived)} availableProjects={registeredProjects} menuRef={menuBoxRef} onRename={(t) => startInlineEdit("session", t.id, t.cwd, getSessionTitle(t))} onTogglePin={(t) => runStore((s) => s.pinSession(t.id))} onCompareSplit={(t) => runStore((s) => s.selectSession(t, { split: true }))} onOpenTeleport={(t, rect) => setActiveMenu({ kind: "teleport", session: t, ...clampPopoverPosition(rect, 304, 480, true) })} onMoveToProject={(t, targetPath) => runStore((s) => s.reassignSession(t.id, targetPath))} onExportHtml={(t) => void runAction(async () => (await loadSessionMenus()).exportSessionHtmlAndDownload(t.id))} onToggleArchive={(t) => { if (sessionMeta[t.id]?.archived) runStore((s) => s.archiveSession(t.id, false)); else void handleSessionExit("archive", t); }} onDelete={(t) => void handleSessionExit("delete", t)} onClose={() => setActiveMenu(null)} />
        )}
        {activeMenu?.kind === "teleport" && (
          <SessionTeleportPopover session={activeMenu.session} pos={activeMenu} cwd={cwd} isZh={isZhLocale} menuRef={menuBoxRef} onClose={() => setActiveMenu(null)} />
        )}
        {activeMenu?.kind === "project" && (
          <ProjectGroupMenu group={activeMenu.group} pos={activeMenu} isZh={isZhLocale} menuRef={menuBoxRef} onSwitchProject={(p) => runStore((s) => s.switchWorkspace(p))} onNewSession={(p) => void handleNewSession(p)} onStartRename={(g) => startInlineEdit("project", g.key, g.path, g.label)} onTogglePin={(g) => runStore((s) => s.updateProject(g.path, { pinned: !g.pinned }))} onOpenProjectSettings={(p) => { const s = getStore(); s.setSettingsSelectedProject(p); s.openSettingsAt("projects"); }} onRemoveProject={(p) => runStore((s) => s.removeProject(p))} onClose={() => setActiveMenu(null)} />
        )}
      </React.Suspense>
        </>
      )}

      {/* 底部全局设置与快捷键速查入口 */}
      <div className="flex items-center gap-1 border-t border-[var(--border-subtle)] p-2">
        <button type="button" onClick={() => getStore().setSettingsOpen(true)} className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-2.5 text-[14px] text-[var(--text-primary)] transition-all hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] active:scale-[0.985]"><EqIcon name="settings" size={16} className="h-4 w-4" /><span className="truncate">{t("settingsLabel")}</span></button>
        <button type="button" data-testid="sidebar-shortcuts-btn" onClick={() => getStore().setShortcutCheatsheetOpen(true)} title={t("sx.sidebar.keyboardShortcuts")} aria-label={t("sx.sidebar.keyboardShortcuts")} className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-[var(--text-muted)] ${HOVER_TEXT_CLS}`}><EqIcon name="keyboard" size={16} className="h-4 w-4" /></button>
      </div>
      {worktreeExitPrompt && (
        <React.Suspense fallback={null}><WorktreeExitModal open action={worktreeExitPrompt.action} session={worktreeExitPrompt.session} worktree={worktreeExitPrompt.worktree} worktrees={worktreeExitPrompt.worktrees} onRemoveWorktree={async (wt, force) => (await loadSessionMenus()).removeSessionWorktree(worktreeExitPrompt.session.cwd, wt, worktreeExitPrompt.worktrees, force)} onClose={() => setWorktreeExitPrompt(null)} /></React.Suspense>
      )}
      {sessionDrag?.active && (
        <React.Suspense fallback={null}><SessionDragOverlay drag={sessionDrag} locale={locale} /></React.Suspense>
      )}
    </aside>
  );
};
