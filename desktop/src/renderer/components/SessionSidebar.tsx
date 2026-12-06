import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle, ArrowLeftRight, ChevronDown, ChevronRight, ChevronsDownUp, ChevronsUpDown, Clock,
  FolderPlus, Keyboard, ListFilter, MoreHorizontal, Pin, Plus, Search, Settings, SlidersHorizontal,
  SplitSquareHorizontal, X
} from "lucide-react";
import type { BackgroundApprovalItem, BackgroundSessionTaskItem, DesktopSessionInfo, GitWorktreeInfo, RegisteredProjectItem } from "@shared/protocol";
import { formatShortcutForDisplay } from "@shared/shortcuts";
import { formatElapsedCompact } from "../lib/agent-activity";
import { getDesktopClient } from "../lib/client";
import { translate } from "../lib/i18n";
import { isSwarmWorkerSession } from "../lib/swarm-sessions";
import { useImeSafeEnter } from "../lib/useImeSafeEnter";
import { orderQuickSwitchSessions, readSessionSortBy, SESSION_SORT_STORAGE_KEY, sortSessionList, type SessionSortBy } from "../lib/session-order";
import { buildSidebarProjectGroups, normalizeProjectPathKey, readCollapsedGroups, resolveGroupVisibleItems, SIDEBAR_DEFAULT_VISIBLE_SESSIONS, writeCollapsedGroups, type SidebarProjectGroup } from "../lib/sidebar-projects";
import { BRAND_THEME_META, createSpring, isReducedMotionActive, useSpringIndicator, type SpringController } from "../lib/spring";
import { findMainWorktree, findSessionWorktree, normalizeWorktreePath, resolveMainBranch, resolveWorktreeExitPlan, type WorktreeExitAction } from "../lib/worktree-exit";
import { useDesktopStore } from "../store/useDesktopStore";
import { NerdChatStreamIcon, NerdCodeWorkspaceIcon, NerdCoworkMeshIcon } from "./NerdIcons";
import { ProjectCreateModal } from "./ProjectCreateModal";
import { WorktreeExitModal } from "./WorktreeExitModal";
import { ProjectGroupMenu } from "./sidebar/ProjectGroupMenu";
import { exportSessionHtmlAndDownload } from "./sidebar/SessionExportItem";
import { clampPopoverPosition, SessionRowActionMenu, SessionTeleportPopover, SessionViewMenu } from "./sidebar/SessionRowMenus";
import { SidebarSwarmBucket } from "./sidebar/SidebarSwarmBucket";

type ActiveMenuState =
  | { kind: "view"; top: number; left: number }
  | { kind: "row"; session: DesktopSessionInfo; top: number; left: number }
  | { kind: "teleport"; session: DesktopSessionInfo; top: number; left: number }
  | { kind: "project"; group: SidebarProjectGroup; top: number; left: number };

type InlineEditState = {
  kind: "session" | "project";
  key: string;
  path: string;
  initial: string;
  value: string;
};

/** 从完整目录路径中提取末端文件夹名作为回退展示名称 */
function extractProjectName(cwd: string): string {
  const parts = cwd.split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] ?? (cwd || "workspace");
}

/** 构造用于右键菜单视口边界裁剪的虚拟坐标矩形 */
function toPointRect(x: number, y: number): DOMRect {
  return { left: x, right: x, top: y, bottom: y, width: 0, height: 0, x, y, toJSON: () => ({}) } as DOMRect;
}

/** 在不分组视图下解析单条会话所属项目的展示徽标文本 */
function resolveSessionProjectLabel(
  sessionCwd: string,
  registeredProjects: readonly RegisteredProjectItem[],
  isZh: boolean
): string {
  const normSession = normalizeProjectPathKey(sessionCwd);
  if (!normSession) return isZh ? "临时" : "Scratch";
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
  if (bestMatch) return bestMatch.name?.trim() || extractProjectName(bestMatch.path);
  if (normSession.includes("/.equaxis/scratch-sessions")) return isZh ? "临时" : "Scratch";
  return extractProjectName(sessionCwd);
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
  const activeSessionId = useDesktopStore((s) => s.activeSessionId);
  const splitSessionId = useDesktopStore((s) => s.splitSessionId);
  const sessionMeta = useDesktopStore((s) => s.sessionMeta);
  const sessionFilter = useDesktopStore((s) => s.sessionFilter);
  const sessionGroupBy = useDesktopStore((s) => s.sessionGroupBy);
  const scheduledTasks = useDesktopStore((s) => s.scheduledTasks);
  const approvals = useDesktopStore((s) => s.approvals);
  const backgroundTasks = useDesktopStore((s) => s.backgroundTasks);
  const hubDaemonManaged = useDesktopStore((s) => Boolean(s.settings.system.hubDaemonManaged));

  const isZh = locale === "zh";
  const [sortBy, setSortBy] = useState<SessionSortBy>(readSessionSortBy);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>(readCollapsedGroups);
  const [expandedLongGroups, setExpandedLongGroups] = useState<Record<string, boolean>>({});
  const [showSearch, setShowSearch] = useState(false);
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);
  const [bgExpanded, setBgExpanded] = useState(true);
  const [bgNowMs, setBgNowMs] = useState(() => Date.now());
  const [resolvingBgApprovalId, setResolvingBgApprovalId] = useState<string | null>(null);
  const [projectModalOpen, setProjectModalOpen] = useState(false);
  const [exitingSessionIds, setExitingSessionIds] = useState<string[]>([]);
  const [actionError, setActionError] = useState<string | null>(null);
  const [worktreeExitPrompt, setWorktreeExitPrompt] = useState<{
    action: WorktreeExitAction; session: DesktopSessionInfo; worktree: GitWorktreeInfo; worktrees: GitWorktreeInfo[];
  } | null>(null);
  const [activeMenu, setActiveMenu] = useState<ActiveMenuState | null>(null);
  const [inlineEdit, setInlineEdit] = useState<InlineEditState | null>(null);

  const exitingSessionsRef = useRef<Set<string>>(new Set());
  const menuBoxRef = useRef<HTMLDivElement>(null);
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

  const modeBarRef = useRef<HTMLDivElement>(null);
  const modePillRef = useSpringIndicator<"chat" | "code">({
    containerRef: modeBarRef, activeKey: topMode, itemSelector: (id) => `[data-nav-mode="${id}"]`,
    axis: "x", brandTheme, enabled: sidebarView === "sessions", layoutDeps: [locale]
  });

  // 水银悬停背板同源零 padding 舞台
  const mercuryStageRef = useRef<HTMLDivElement>(null);
  const mercuryPlateRef = useRef<HTMLDivElement>(null);
  const mercurySpringRef = useRef<SpringController | null>(null);
  const mercuryVisibleRef = useRef(false);

  if (!mercurySpringRef.current) {
    mercurySpringRef.current = createSpring((y) => {
      if (mercuryPlateRef.current) mercuryPlateRef.current.style.transform = `translate3d(0, ${y.toFixed(2)}px, 0)`;
    }, BRAND_THEME_META[brandTheme]?.springs.flow);
  }
  useEffect(() => {
    mercurySpringRef.current?.config((BRAND_THEME_META[brandTheme] ?? BRAND_THEME_META.obsidian).springs.flow);
  }, [brandTheme]);
  useEffect(() => () => mercurySpringRef.current?.destroy(), []);

  const hideMercuryPlate = () => {
    mercuryVisibleRef.current = false;
    if (mercuryPlateRef.current) mercuryPlateRef.current.style.opacity = "0";
  };

  const trackMercuryPlate = (el: HTMLElement, isActive: boolean) => {
    const plate = mercuryPlateRef.current;
    if (!plate) return;
    if (isActive || isReducedMotionActive()) { hideMercuryPlate(); return; }
    const stage = mercuryStageRef.current;
    const y = stage ? el.getBoundingClientRect().top - stage.getBoundingClientRect().top : el.offsetTop;
    const h = el.offsetHeight;
    if (h <= 0) return;
    plate.style.height = `${h}px`;
    const firstShow = !mercuryVisibleRef.current;
    mercuryVisibleRef.current = true;
    plate.style.opacity = "1";
    mercurySpringRef.current?.to(y, firstShow);
  };

  useEffect(() => {
    const triggerRefresh = () => void useDesktopStore.getState().refreshBackgroundTasks();
    triggerRefresh();
    if (typeof window === "undefined") return;
    window.addEventListener("equaxis:ws-reconnected", triggerRefresh);
    window.addEventListener("focus", triggerRefresh);
    return () => {
      window.removeEventListener("equaxis:ws-reconnected", triggerRefresh);
      window.removeEventListener("focus", triggerRefresh);
    };
  }, [cwd, hubDaemonManaged]);

  const bgActiveSessions = useMemo(
    () => (backgroundTasks?.sessions ?? []).filter((s) => s.isRunning || s.pendingApprovalCount > 0 || s.detached),
    [backgroundTasks]
  );
  const bgPendingApprovals = backgroundTasks?.pendingApprovals ?? [];
  const bgRunningCount = backgroundTasks?.totalRunning ?? 0;
  const bgPendingCount = backgroundTasks?.totalPendingApprovals ?? bgPendingApprovals.length;
  const hasRunningBgSession = bgActiveSessions.some((s) => s.isRunning);

  useEffect(() => {
    if (!hasRunningBgSession) return;
    setBgNowMs(Date.now());
    const timer = window.setInterval(() => setBgNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasRunningBgSession]);

  useEffect(() => {
    try { localStorage.setItem(SESSION_SORT_STORAGE_KEY, sortBy); } catch { /* 忽略存储异常 */ }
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
      if (menuBoxRef.current && !menuBoxRef.current.contains(target) && !target?.closest(triggerSelectorMap[activeMenu.kind])) {
        setActiveMenu(null);
      }
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setActiveMenu(null); };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey); };
  }, [activeMenu]);

  useEffect(() => {
    if (inlineEdit) {
      window.requestAnimationFrame(() => { inlineInputRef.current?.focus(); inlineInputRef.current?.select(); });
    }
  }, [inlineEdit?.kind, inlineEdit?.key]);

  const getSessionTitle = (session: DesktopSessionInfo): string =>
    sessionMeta[session.id]?.customName || session.name || session.firstMessage || session.id.slice(0, 8);

  // 按归档状态过滤并排序后的基础会话列表（搜索词交给 buildSidebarProjectGroups 统一匹配项目名与会话名）
  const filteredSessions = useMemo(() => {
    const list = sessions.filter((s) =>
      sessionFilter === "archived" ? Boolean(sessionMeta[s.id]?.archived) : !sessionMeta[s.id]?.archived
    );
    return sortSessionList(list, sessionMeta, sortBy);
  }, [sessionFilter, sessionMeta, sessions, sortBy]);

  const quickSlotBySessionId = useMemo(() => {
    const map = new Map<string, number>();
    const normalSessions = sessions.filter((s) => !isSwarmWorkerSession(s));
    orderQuickSwitchSessions(normalSessions, sessionMeta, sortBy).slice(0, 9).forEach((s, i) => map.set(s.id, i + 1));
    return map;
  }, [sessionMeta, sessions, sortBy]);

  const projectGroups = useMemo(
    () => buildSidebarProjectGroups({ registeredProjects, sessions: filteredSessions, activeCwd: cwd, sessionGroupBy, isZh, searchQuery: query, sessionMeta }),
    [registeredProjects, filteredSessions, cwd, sessionGroupBy, isZh, query, sessionMeta]
  );

  const projectGroupCount = useMemo(() => projectGroups.filter((g) => g.kind === "project").length, [projectGroups]);
  const recentTotalCount = projectGroups[0]?.totalCount ?? filteredSessions.length;
  const allCollapsed = projectGroups.length > 0 && projectGroups.every((g) => Boolean(collapsedGroups[g.key]));
  const enabledSchedulesCount = scheduledTasks.filter((t) => t.enabled).length;

  const handleLocateBackgroundSession = (bgSess: BackgroundSessionTaskItem) =>
    runAction(async () => {
      const store = useDesktopStore.getState();
      const existing = sessions.find((s) => s.id === bgSess.sessionId);
      if (existing) { await store.selectSession(existing); return; }
      if (bgSess.cwd && normalizeProjectPathKey(bgSess.cwd) !== normalizeProjectPathKey(cwd)) await store.switchWorkspace(bgSess.cwd);
      else await store.refreshSessions();
      const afterSwitch = useDesktopStore.getState().sessions.find((s) => s.id === bgSess.sessionId);
      if (afterSwitch) await useDesktopStore.getState().selectSession(afterSwitch);
    });

  const handleSidebarBackgroundApproval = async (item: BackgroundApprovalItem, decision: "approve" | "deny") => {
    if (resolvingBgApprovalId) return;
    setResolvingBgApprovalId(item.id);
    try {
      await runAction(() => useDesktopStore.getState().resolveBackgroundApproval({
        approvalId: item.id, decision,
        ...(item.sessionId ? { sessionId: item.sessionId } : {}), ...(item.cwd ? { cwd: item.cwd } : {})
      }));
    } finally { setResolvingBgApprovalId(null); }
  };

  const handleCreateSessionTask = async (task: () => Promise<unknown>) => {
    if (creating) return;
    setCreating(true);
    try { await runAction(task); } finally { setCreating(false); }
  };
  const handleNewSession = (targetCwd?: string) =>
    handleCreateSessionTask(() => useDesktopStore.getState().createSession(targetCwd ? { cwd: targetCwd } : undefined));
  const handleCreateUnassignedSession = () =>
    handleCreateSessionTask(() => useDesktopStore.getState().createUnassignedSession());
  const toggleGroupCollapsed = (groupKey: string) =>
    setCollapsedGroups((prev) => ({ ...prev, [groupKey]: !prev[groupKey] }));

  const handleToggleCollapseAll = () => {
    if (allCollapsed) { setCollapsedGroups({}); return; }
    const next: Record<string, boolean> = { ...collapsedGroups };
    for (const group of projectGroups) next[group.key] = true;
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
      await runAction(() => useDesktopStore.getState().updateProject(path, { name: trimmed }));
      return;
    }
    await runAction(() => useDesktopStore.getState().renameSession(key, trimmed));
  };

  const inlineImeHandlers = useImeSafeEnter<HTMLInputElement>({
    allowShiftEnter: false, stopPropagation: true,
    onEnter: () => { const cur = inlineEditRef.current; if (cur) void commitInlineEdit(cur.kind, cur.key); },
    onEscape: cancelInlineEdit,
    onBlur: () => { const cur = inlineEditRef.current; if (cur) void commitInlineEdit(cur.kind, cur.key); }
  });

  const executeSessionExitAction = async (action: WorktreeExitAction, sessionId: string) => {
    const store = useDesktopStore.getState();
    if (action === "archive") await store.archiveSession(sessionId, true);
    else await store.deleteSession(sessionId);
  };

  const removeSessionWorktree = async (
    sessionCwd: string, wt: GitWorktreeInfo, allWorktrees: readonly GitWorktreeInfo[], force: boolean
  ) => {
    const store = useDesktopStore.getState();
    const mainWt = findMainWorktree(allWorktrees);
    const anyMainWt = allWorktrees.find((w) => w.isMain) ?? null;
    const normWt = normalizeWorktreePath(wt.path);
    const normStoreCwd = normalizeWorktreePath(store.cwd);
    // 若当前活跃工作区正是即将移除的 Worktree，先切回主工作树避免 Windows 目录句柄占用
    if (normStoreCwd === normWt && mainWt && normalizeWorktreePath(mainWt.path) !== normWt) {
      await store.switchWorkspace(mainWt.path);
      await store.removeWorktree(wt.path, force);
      return;
    }
    if (normStoreCwd !== normWt && allWorktrees.some((w) => normalizeWorktreePath(w.path) === normStoreCwd)) {
      await store.removeWorktree(wt.path, force);
      return;
    }
    await getDesktopClient().gitWorktreeRemove({ cwd: mainWt?.path ?? anyMainWt?.path ?? sessionCwd, worktreePath: wt.path, force });
  };

  const handleSessionExit = async (action: WorktreeExitAction, session: DesktopSessionInfo) => {
    if (exitingSessionsRef.current.has(session.id)) return;
    exitingSessionsRef.current.add(session.id);
    setActionError(null);
    setExitingSessionIds((prev) => (prev.includes(session.id) ? prev : [...prev, session.id]));
    try {
      if (!session.cwd) { await executeSessionExitAction(action, session.id); return; }
      const worktrees = await getDesktopClient().gitWorktrees({ cwd: session.cwd }).catch(() => [] as GitWorktreeInfo[]);
      const matchedWt = findSessionWorktree(session.cwd, worktrees);
      const plan = resolveWorktreeExitPlan(action, matchedWt);
      if (plan === "none" || !matchedWt) { await executeSessionExitAction(action, session.id); return; }
      if (plan === "auto-clean") {
        try {
          await removeSessionWorktree(session.cwd, matchedWt, worktrees, false);
        } catch {
          const refreshed = await getDesktopClient().gitWorktrees({ cwd: session.cwd }).catch(() => [] as GitWorktreeInfo[]);
          const latestWt = findSessionWorktree(session.cwd, refreshed);
          if (latestWt) { setWorktreeExitPrompt({ action, session, worktree: latestWt, worktrees: refreshed }); return; }
        }
        await executeSessionExitAction(action, session.id);
        return;
      }
      setWorktreeExitPrompt({ action, session, worktree: matchedWt, worktrees });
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

  /** 渲染单条会话行（水银悬停背板、快捷键提示、不分组项目胶囊及行内重命名） */
  const renderSessionRow = (session: DesktopSessionInfo) => {
    const isPinned = Boolean(sessionMeta[session.id]?.pinned);
    const isExiting = exitingSessionIds.includes(session.id);
    const isActive = sidebarView === "sessions" && session.id === activeSessionId;
    const isSplit = session.id === splitSessionId;
    const title = getSessionTitle(session);
    const isEditing = inlineEdit?.kind === "session" && inlineEdit.key === session.id;
    const isRowMenuOpen = activeMenu?.kind === "row" && activeMenu.session.id === session.id;
    const isTeleportOpen = activeMenu?.kind === "teleport" && activeMenu.session.id === session.id;
    const quickSlot = sessionFilter === "archived" ? undefined : quickSlotBySessionId.get(session.id);
    const rowTooltip = quickSlot ? `${title} (${formatShortcutForDisplay(`Mod+Alt+${quickSlot}`)})` : title;
    const projectPill = sessionGroupBy === "recent" ? resolveSessionProjectLabel(session.cwd, registeredProjects, isZh) : "";
    const rowStateClass = isActive
      ? "eq-active-anchor bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
      : isSplit ? "bg-[var(--status-warn-soft)] font-medium text-[var(--text-primary)]" : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]";
    const selectThis = (split: boolean) =>
      void useDesktopStore.getState().selectSession(session, split ? { split: true } : undefined).catch(reportActionError);

    return (
      <div
        key={session.id} data-testid={`session-row-${session.id}`} role="button" tabIndex={0} title={rowTooltip}
        onPointerEnter={(e) => trackMercuryPlate(e.currentTarget, isActive)}
        onClick={(e) => { if (!isEditing) selectThis(e.ctrlKey || e.metaKey); }}
        onKeyDown={(e) => { if (!isEditing && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); selectThis(e.ctrlKey || e.metaKey); } }}
        className={`group relative z-10 flex h-8 cursor-pointer items-center justify-between gap-1.5 rounded-md px-2.5 text-[12.5px] transition-all active:scale-[0.985] ${isExiting ? "pointer-events-none opacity-55" : ""} ${rowStateClass}`}
      >
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {session.isRunning && <span title={translate(locale, "sessionRunning")} className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-[var(--accent-primary)]" />}
          {isEditing ? renderInlineInput("session", session.id, undefined, "h-6 text-[12px]") : <span className="truncate">{title}</span>}
        </div>
        {!isEditing && (
          <div className="flex shrink-0 items-center gap-0.5">
            {projectPill && <span data-testid={`session-project-pill-${session.id}`} title={session.cwd || projectPill} className="max-w-[78px] shrink-0 truncate rounded bg-[var(--bg-canvas)]/80 px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">{projectPill}</span>}
            {isExiting && <span className="mr-1 rounded bg-[var(--status-danger-soft)] px-1 py-0.5 text-[10px] font-medium text-[var(--status-danger)]">{isZh ? "删除中…" : "Deleting…"}</span>}
            {isSplit && <SplitSquareHorizontal className="h-3 w-3 text-[var(--status-warn)]" />}
            {isPinned && !isRowMenuOpen && !isTeleportOpen && <Pin className="h-2.5 w-2.5 text-[var(--accent-primary)] group-hover:hidden" />}
            <button
              type="button" data-session-teleport-trigger="true" data-testid={`session-teleport-btn-${session.id}`} aria-label={translate(locale, "a11y.teleportSession")} title={translate(locale, "a11y.teleportSession")}
              onClick={(e) => { e.stopPropagation(); setActiveMenu(isTeleportOpen ? null : { kind: "teleport", session, ...clampPopoverPosition(e.currentTarget.getBoundingClientRect(), 304, 480, true) }); }}
              className={`flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] transition-opacity hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)] ${isTeleportOpen ? "bg-[var(--bg-surface)] text-[var(--accent-primary)] opacity-100" : isActive || isRowMenuOpen ? "opacity-75 group-hover:opacity-100" : "opacity-0 group-hover:opacity-100"}`}
            ><ArrowLeftRight className="h-3.5 w-3.5" /></button>
            <button
              type="button" data-session-more-trigger="true" data-testid={`session-more-btn-${session.id}`} aria-label={translate(locale, "a11y.moreActions")} title={translate(locale, "a11y.moreActions")}
              onClick={(e) => { e.stopPropagation(); setActiveMenu(isRowMenuOpen ? null : { kind: "row", session, ...clampPopoverPosition(e.currentTarget.getBoundingClientRect(), 196, 300, true) }); }}
              className={`flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] transition-opacity hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)] ${isActive || isRowMenuOpen ? "opacity-100" : "opacity-0 group-hover:opacity-100"}`}
            ><MoreHorizontal className="h-3.5 w-3.5" /></button>
          </div>
        )}
      </div>
    );
  };

  return (
    <aside className="flex h-full w-full flex-col overflow-hidden border-r border-[var(--border-subtle)] bg-[var(--bg-sidebar)] select-none">
      {/* 顶部工作模式切换栏（同心物理弹簧胶囊） */}
      <div className="border-b border-[var(--border-subtle)] px-2.5 pt-2.5 pb-2">
        <div ref={modeBarRef} role="tablist" aria-label="Workspace mode" className="relative grid grid-cols-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-[3px]">
          <div ref={modePillRef} aria-hidden="true" className="eq-spring-pill pointer-events-none absolute top-[3px] bottom-[3px] left-0 rounded-md opacity-0 transition-opacity duration-150" />
          {([{ id: "chat" as const, labelKey: "navChat" as const, icon: NerdChatStreamIcon }, { id: "code" as const, labelKey: "navCode" as const, icon: NerdCodeWorkspaceIcon }] as const).map(({ id, labelKey, icon: Icon }) => {
            const active = sidebarView === "sessions" && topMode === id;
            return (
              <button
                key={id} type="button" role="tab" data-nav-mode={id} aria-selected={active}
                onClick={() => useDesktopStore.getState().setTopMode(id)}
                className={`relative z-10 flex h-7 items-center justify-center gap-1.5 rounded-md text-[12px] font-medium transition-colors active:scale-[0.96] ${active ? "font-semibold text-[var(--text-primary)]" : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"}`}
              >
                <Icon className={`h-3.5 w-3.5 ${active ? "text-[var(--accent-primary)]" : "text-[var(--text-muted)]"}`} />
                <span>{translate(locale, labelKey)}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* 顶部主操作区：新建会话、新建/打开项目及功能导航 */}
      <div className="space-y-1 border-b border-[var(--border-subtle)] p-2.5">
        <div className="flex items-center gap-1.5">
          <button type="button" data-testid="sidebar-new-session-btn" onClick={() => void handleNewSession()} disabled={creating} className="flex h-8 min-w-0 flex-1 items-center justify-between rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 px-2.5 text-[12.5px] font-medium text-[var(--text-primary)] transition-all hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)] active:scale-[0.985] disabled:opacity-60">
            <span className="flex items-center gap-2 truncate">
              <span className="flex h-4.5 w-4.5 shrink-0 items-center justify-center rounded-md bg-[var(--accent-soft)] text-[var(--accent-primary)]"><Plus className="h-3 w-3 stroke-[2.25]" /></span>
              <span className="truncate">{translate(locale, "newSession")}</span>
            </span>
            {formatShortcutForDisplay(shortcuts.newSession) && (
              <kbd className="rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono text-[9.5px] text-[var(--text-muted)]">{formatShortcutForDisplay(shortcuts.newSession)}</kbd>
            )}
          </button>
          <button type="button" data-testid="sidebar-new-project-btn" title={isZh ? "新建或打开项目" : "New or open project"} aria-label={isZh ? "新建或打开项目" : "New or open project"} onClick={() => setProjectModalOpen(true)} className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 text-[var(--text-secondary)] transition-all hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)] hover:text-[var(--accent-primary)] active:scale-[0.96]">
            <FolderPlus className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="space-y-0.5 pt-1">
          {[
            { id: "cowork" as const, labelKey: "navCowork" as const, icon: NerdCoworkMeshIcon, count: approvals.length, warn: true },
            { id: "scheduled" as const, labelKey: "navScheduled" as const, icon: Clock, count: enabledSchedulesCount, warn: false },
            { id: "customize" as const, labelKey: "navCustomize" as const, icon: SlidersHorizontal, count: 0, warn: false }
          ].map(({ id, labelKey, icon: Icon, count, warn }) => {
            const active = sidebarView === id;
            return (
              <button key={id} type="button" onClick={() => useDesktopStore.getState().setSidebarView(active ? "sessions" : id)} className={`flex h-8 w-full items-center justify-between rounded-md px-2.5 text-[12.5px] transition-all active:scale-[0.985] ${active ? "eq-active-anchor bg-[var(--bg-active)] font-medium text-[var(--text-primary)]" : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"}`}>
                <span className="flex items-center gap-2">
                  <Icon className={`h-3.5 w-3.5 ${active ? "text-[var(--accent-primary)]" : "text-[var(--text-muted)]"}`} />
                  <span>{translate(locale, labelKey)}</span>
                </span>
                {count > 0 && <span className={`tabular-nums rounded-full px-1.5 py-0.5 font-mono text-[10px] ${warn ? "bg-[var(--status-warn-soft)] font-medium text-[var(--status-warn)]" : "bg-[var(--bg-surface)] text-[var(--text-muted)]"}`}>{count}</span>}
              </button>
            );
          })}
        </div>
      </div>

      {/* 后台托管任务与跨会话快捷审批 */}
      {(bgActiveSessions.length > 0 || bgPendingApprovals.length > 0 || hubDaemonManaged) && (
        <div data-testid="sidebar-background-tasks" className="border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]/45 px-2.5 py-2">
          <div className="flex items-center justify-between gap-1.5">
            <button type="button" onClick={() => setBgExpanded((v) => !v)} className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-[11.5px] font-medium text-[var(--text-primary)]">
              <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${bgRunningCount > 0 ? "animate-pulse bg-[var(--accent-primary)]" : bgPendingCount > 0 ? "bg-[var(--status-warn)]" : "bg-[var(--text-muted)]"}`} />
              <span className="truncate">{isZh ? "后台任务" : "Background"}</span>
              {(backgroundTasks?.managedByHub || hubDaemonManaged) && <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1 py-0.5 font-mono text-[9.5px] text-[var(--text-muted)]">Hub</span>}
            </button>
            <div className="flex shrink-0 items-center gap-1">
              {bgRunningCount > 0 && <span data-testid="sidebar-bg-running-count" className="tabular-nums rounded-full bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[var(--accent-primary)]">{isZh ? `运行 ${bgRunningCount}` : `${bgRunningCount} run`}</span>}
              {bgPendingCount > 0 && <span data-testid="sidebar-bg-pending-count" className="tabular-nums rounded-full bg-[var(--status-warn-soft)] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[var(--status-warn)]">{isZh ? `审批 ${bgPendingCount}` : `${bgPendingCount} apr`}</span>}
              {(bgActiveSessions.length > 0 || bgPendingApprovals.length > 0) && (
                <button type="button" onClick={() => setBgExpanded((v) => !v)} aria-label={isZh ? "展开或折叠后台任务" : "Toggle background tasks"} className="rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]">{bgExpanded ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}</button>
              )}
            </div>
          </div>
          {bgExpanded && (bgActiveSessions.length > 0 || bgPendingApprovals.length > 0) && (
            <div className="mt-1.5 space-y-1">
              {bgActiveSessions.slice(0, 4).map((bgSess) => {
                const matched = sessions.find((s) => s.id === bgSess.sessionId);
                const label = matched ? getSessionTitle(matched) : bgSess.name?.trim() || bgSess.sessionId.slice(0, 8);
                const startedTs = Date.parse(bgSess.startedAt || "");
                const liveElapsedMs = bgSess.isRunning && Number.isFinite(startedTs) ? Math.max(bgSess.elapsedMs, bgNowMs - startedTs) : bgSess.elapsedMs;
                return (
                  <button key={bgSess.sessionId} type="button" data-testid={`sidebar-bg-session-${bgSess.sessionId}`} onClick={() => void handleLocateBackgroundSession(bgSess)} title={bgSess.cwd || label} className="flex w-full items-center justify-between gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)]/75 px-2 py-1 text-left text-[11px] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]">
                    <span className="flex min-w-0 flex-1 items-center gap-1.5">
                      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${bgSess.pendingApprovalCount > 0 ? "bg-[var(--status-warn)]" : bgSess.isRunning ? "animate-pulse bg-[var(--accent-primary)]" : "bg-[var(--text-muted)]"}`} />
                      <span className="truncate">{label}</span>
                      {bgSess.detached && <span className="shrink-0 font-mono text-[9.5px] text-[var(--text-muted)]">detach</span>}
                    </span>
                    <span className="tabular-nums shrink-0 font-mono text-[10px] text-[var(--text-muted)]">{formatElapsedCompact(liveElapsedMs)}</span>
                  </button>
                );
              })}
              {bgPendingApprovals.slice(0, 4).map((item) => {
                const busy = resolvingBgApprovalId === item.id;
                return (
                  <div key={`${item.sessionId}-${item.id}`} data-testid={`sidebar-bg-approval-${item.id}`} className="rounded-md border border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)]/45 px-2 py-1.5 text-[11px]">
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="truncate font-medium text-[var(--text-primary)]">{item.toolName}</span>
                      {item.sessionId && (
                        <button type="button" onClick={() => { const t = bgActiveSessions.find((s) => s.sessionId === item.sessionId); if (t) void handleLocateBackgroundSession(t); }} className="shrink-0 font-mono text-[9.5px] text-[var(--accent-primary)] hover:underline">{item.sessionId.slice(0, 6)}</button>
                      )}
                    </div>
                    {item.summary && <div className="mt-0.5 truncate text-[10.5px] text-[var(--text-secondary)]">{item.summary}</div>}
                    <div className="mt-1.5 flex items-center gap-1.5">
                      <button type="button" data-testid={`sidebar-bg-approve-${item.id}`} disabled={resolvingBgApprovalId !== null} onClick={() => void handleSidebarBackgroundApproval(item, "approve")} className="flex-1 rounded bg-[var(--accent-primary)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--accent-ink)] transition-opacity hover:opacity-90 disabled:opacity-50">
                        {busy ? "..." : isZh ? "✓ 批准" : "✓ Approve"}
                      </button>
                      <button type="button" data-testid={`sidebar-bg-deny-${item.id}`} disabled={resolvingBgApprovalId !== null} onClick={() => void handleSidebarBackgroundApproval(item, "deny")} className="flex-1 rounded border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-50">
                        {isZh ? "✕ 拒绝" : "✕ Deny"}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* 按需展开的搜索栏 */}
      {showSearch && (
        <div className="border-b border-[var(--border-subtle)] px-2.5 py-1.5">
          <div className="relative flex items-center">
            <Search className="pointer-events-none absolute left-2 h-3 w-3 text-[var(--text-muted)]" />
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={translate(locale, "filterSessionsPlaceholder")} autoFocus className="h-7 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-input)] pr-6 pl-6.5 text-[11.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]" />
            <button type="button" onClick={() => { setQuery(""); setShowSearch(false); }} aria-label={isZh ? "关闭搜索" : "Close search"} className="absolute right-1.5 rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"><X className="h-3 w-3" /></button>
          </div>
        </div>
      )}

      {/* 「项目与会话」统一标题栏 */}
      <div data-testid="sidebar-projects-header" aria-label={isZh ? "项目与会话" : "Projects & Sessions"} className="flex items-center justify-between gap-1 border-b border-[var(--border-subtle)]/70 px-2.5 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-[11px] font-semibold tracking-wide text-[var(--text-muted)]">
            {sessionGroupBy === "recent" ? (isZh ? `全部会话 (${recentTotalCount})` : `All Sessions (${recentTotalCount})`) : isZh ? `项目 (${projectGroupCount})` : `Projects (${projectGroupCount})`}
          </span>
          {sessionGroupBy === "project" && projectGroups.length > 0 && (
            <button type="button" data-testid="sidebar-collapse-all-btn" onClick={handleToggleCollapseAll} title={allCollapsed ? (isZh ? "全部展开" : "Expand all") : isZh ? "全部折叠" : "Collapse all"} className="flex h-5 shrink-0 items-center gap-0.5 rounded px-1 text-[10.5px] text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]">
              {allCollapsed ? <ChevronsUpDown className="h-3 w-3" /> : <ChevronsDownUp className="h-3 w-3" />}
              <span>{allCollapsed ? (isZh ? "全部展开" : "Expand") : isZh ? "全部折叠" : "Collapse"}</span>
            </button>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <button type="button" data-testid="sidebar-search-toggle-btn" aria-pressed={showSearch} aria-label={translate(locale, "a11y.searchSessionsProjects")} title={translate(locale, "a11y.searchSessionsProjects")} onClick={() => setShowSearch((prev) => { if (prev) setQuery(""); return !prev; })} className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors ${showSearch || query.trim() ? "bg-[var(--bg-elevated)] text-[var(--accent-primary)]" : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"}`}><Search className="h-3.5 w-3.5" /></button>
          <button type="button" data-testid="session-view-menu-btn" aria-haspopup="menu" aria-expanded={activeMenu?.kind === "view"} aria-label={translate(locale, "a11y.viewFilterOptions")} title={translate(locale, "a11y.viewFilterOptions")} onClick={(e) => setActiveMenu(activeMenu?.kind === "view" ? null : { kind: "view", ...clampPopoverPosition(e.currentTarget.getBoundingClientRect(), 232, 260, true) })} className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors ${activeMenu?.kind === "view" || sessionFilter === "archived" || sessionGroupBy === "recent" ? "bg-[var(--bg-elevated)] text-[var(--text-primary)]" : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"}`}><ListFilter className="h-3.5 w-3.5" /></button>
          <button type="button" data-testid="session-quick-new-btn" disabled={creating} aria-label={translate(locale, "newSession")} title={translate(locale, "newSession")} onClick={() => void handleNewSession()} className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"><Plus className="h-3.5 w-3.5" /></button>
        </div>
      </div>

      {/* 多项目会话树与零 padding 水银悬停舞台 */}
      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
        {actionError && (
          <div data-testid="sidebar-action-error" className="mb-2 flex items-start gap-1.5 rounded-lg border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-2.5 py-1.5 text-[11px] text-[var(--status-danger)]">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 flex-1 break-all">{actionError}</span>
            <button type="button" onClick={() => setActionError(null)} aria-label={isZh ? "关闭提示" : "Dismiss"} className="shrink-0 rounded p-0.5 hover:bg-[var(--status-danger)]/15"><X className="h-3 w-3" /></button>
          </div>
        )}

        <div ref={mercuryStageRef} onPointerLeave={hideMercuryPlate} className="relative">
          <div ref={mercuryPlateRef} aria-hidden="true" className="eq-mercury-plate pointer-events-none absolute top-0 right-0 left-0 rounded-md opacity-0 transition-opacity duration-150" />
          {projectGroups.length === 0 ? (
            <div className="relative z-10 px-2.5 py-6 text-center text-[11.5px] text-[var(--text-muted)]">{translate(locale, "noSessionsFiltered")}</div>
          ) : (
            <div className="space-y-2.5">
              {projectGroups.map((group) => {
                const isAllMode = group.kind === "all";
                const isProject = group.kind === "project";
                const isCollapsed = !isAllMode && Boolean(collapsedGroups[group.key]);
                const isEditingProj = isProject && inlineEdit?.kind === "project" && inlineEdit.key === group.key;
                const isProjMenuOpen = activeMenu?.kind === "project" && activeMenu.group.key === group.key;
                const isLongExpanded = Boolean(expandedLongGroups[group.key]);
                const { visibleItems, hiddenCount } = resolveGroupVisibleItems(
                  group, isLongExpanded, Boolean(query.trim()), projectGroupCount, activeSessionId
                );
                const showExpandToggle = !query.trim() && (hiddenCount > 0 || (isLongExpanded && projectGroupCount > 1 && group.items.length > SIDEBAR_DEFAULT_VISIBLE_SESSIONS));

                return (
                  <div key={group.key} data-testid={isProject ? `project-group-${group.key}` : `session-group-${group.key}`} className="space-y-0.5">
                    {!isAllMode && (
                      <div
                        data-testid={`project-header-${group.key}`}
                        onContextMenu={(e) => {
                          if (!isProject) return;
                          e.preventDefault();
                          setActiveMenu({ kind: "project", group, ...clampPopoverPosition(toPointRect(e.clientX, e.clientY), 212, 260, false) });
                        }}
                        className={`group/proj relative z-10 flex h-7 items-center justify-between gap-1 rounded-md px-1.5 text-[12px] transition-colors ${group.isActiveProject ? "bg-[var(--bg-hover)]/65 text-[var(--text-primary)]" : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]/50 hover:text-[var(--text-primary)]"}`}
                      >
                        <div className="flex min-w-0 flex-1 items-center gap-1">
                          <button type="button" onClick={() => toggleGroupCollapsed(group.key)} aria-label={isCollapsed ? (isZh ? "展开分组" : "Expand") : isZh ? "折叠分组" : "Collapse"} className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]">
                            {isCollapsed ? <ChevronRight className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                          </button>
                          {isProject && <span title={group.isActiveProject ? (isZh ? "当前活跃项目" : "Active project") : group.path} className={`h-1.5 w-1.5 shrink-0 rounded-full ${group.isActiveProject ? "bg-[var(--accent-primary)] ring-2 ring-[var(--accent-soft)]" : "bg-[var(--text-muted)]/40"}`} />}
                          {isEditingProj ? (
                            renderInlineInput("project", group.key, `project-rename-input-${group.key}`, "h-5.5 text-[11.5px]")
                          ) : (
                            <button
                              type="button" title={group.path || group.label}
                              onClick={() => {
                                if (isProject && !group.isActiveProject && group.path) void runAction(() => useDesktopStore.getState().switchWorkspace(group.path));
                                else toggleGroupCollapsed(group.key);
                              }}
                              className={`min-w-0 flex-1 truncate text-left font-medium ${group.isActiveProject ? "text-[var(--text-primary)]" : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"}`}
                            >{group.label}</button>
                          )}
                        </div>

                        {!isEditingProj && (
                          <div className="flex shrink-0 items-center gap-1">
                            {group.pinned && <Pin className="h-2.5 w-2.5 shrink-0 text-[var(--accent-primary)]" aria-label={isZh ? "已置顶" : "Pinned"} />}
                            {group.runningCount > 0 && (
                              <span data-testid={`project-running-badge-${group.key}`} title={isZh ? `${group.runningCount} 个会话运行中` : `${group.runningCount} running`} className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--status-ok-soft)] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[var(--status-ok)]">
                                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--status-ok)]" />
                                {group.runningCount}
                              </span>
                            )}
                            <span className="tabular-nums shrink-0 rounded-full bg-[var(--bg-canvas)]/75 px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">{group.totalCount}</span>
                            {isProject ? (
                              <div className={`flex items-center gap-0.5 transition-opacity ${group.isActiveProject || isProjMenuOpen ? "opacity-100" : "opacity-60 group-hover/proj:opacity-100"}`}>
                                <button type="button" data-testid={`project-new-session-btn-${group.key}`} disabled={creating} aria-label={translate(locale, "a11y.newSessionInProject")} title={translate(locale, "a11y.newSessionInProject")} onClick={(e) => { e.stopPropagation(); void handleNewSession(group.path); }} className="flex h-5 w-5 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)] disabled:opacity-45"><Plus className="h-3 w-3" /></button>
                                <button type="button" data-project-more-trigger="true" data-testid={`project-more-btn-${group.key}`} aria-label={translate(locale, "a11y.projectActions")} title={translate(locale, "a11y.projectActions")} onClick={(e) => { e.stopPropagation(); setActiveMenu(isProjMenuOpen ? null : { kind: "project", group, ...clampPopoverPosition(e.currentTarget.getBoundingClientRect(), 212, 260, true) }); }} className="flex h-5 w-5 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"><MoreHorizontal className="h-3 w-3" /></button>
                              </div>
                            ) : (
                              <button type="button" data-testid="unassigned-new-session-btn" disabled={creating} aria-label={translate(locale, "a11y.newScratchSession")} title={translate(locale, "a11y.newScratchSession")} onClick={(e) => { e.stopPropagation(); void handleCreateUnassignedSession(); }} className="flex h-5 w-5 items-center justify-center rounded text-[var(--text-muted)] opacity-65 transition-opacity hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)] group-hover/proj:opacity-100 disabled:opacity-45"><Plus className="h-3 w-3" /></button>
                            )}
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
                              <span>{isZh ? "暂无会话 · 点击新建" : "No sessions · Click to create"}</span>
                            </button>
                          ) : (group.swarmItems?.length ?? 0) === 0 ? (
                            <div className="relative z-10 px-2.5 py-4 text-center text-[11.5px] text-[var(--text-muted)]">
                              {sessions.length === 0 ? translate(locale, "noSessions") : translate(locale, "noSessionsFiltered")}
                            </div>
                          ) : null
                        ) : (
                          <>
                            {visibleItems.map(renderSessionRow)}
                            {showExpandToggle && (
                              <button type="button" data-testid={`project-expand-btn-${group.key}`} onClick={() => setExpandedLongGroups((prev) => ({ ...prev, [group.key]: !prev[group.key] }))} className="relative z-10 flex h-7 w-full items-center gap-1.5 rounded-md px-2.5 text-[11px] font-medium text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]">
                                <ChevronDown className={`h-3 w-3 shrink-0 transition-transform ${isLongExpanded ? "rotate-180" : ""}`} />
                                <span>{hiddenCount > 0 ? (isZh ? `展开其余 ${hiddenCount} 条会话` : `Show ${hiddenCount} more sessions`) : isZh ? "收起会话" : "Show fewer"}</span>
                              </button>
                            )}
                          </>
                        )}
                        {(group.swarmItems?.length ?? 0) > 0 && (
                          <SidebarSwarmBucket
                            groupKey={group.key}
                            swarmItems={group.swarmItems!}
                            activeSessionId={activeSessionId}
                            isZh={isZh}
                            autoExpand={Boolean(query.trim())}
                            onSelectSession={(s) => void useDesktopStore.getState().selectSession(s).catch(reportActionError)}
                          />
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
      {activeMenu?.kind === "view" && (
        <SessionViewMenu
          pos={{ top: activeMenu.top, left: activeMenu.left }} isZh={isZh} menuRef={menuBoxRef}
          sessionGroupBy={sessionGroupBy} onChangeGroupBy={(g) => useDesktopStore.getState().setSessionGroupBy(g)}
          sortBy={sortBy} onChangeSortBy={setSortBy}
          sessionFilter={sessionFilter} onChangeFilter={(f) => useDesktopStore.getState().setSessionFilter(f)}
          showSearch={showSearch} onToggleSearch={() => setShowSearch((prev) => { if (prev) setQuery(""); return !prev; })}
          isDefaultView={isDefaultView}
          onResetDefaults={() => {
            const store = useDesktopStore.getState();
            store.setSessionGroupBy("project"); setSortBy("updated"); store.setSessionFilter("active");
            setShowSearch(false); setQuery(""); setCollapsedGroups({}); setExpandedLongGroups({});
          }}
          onViewAll={() => { setCollapsedGroups({}); useDesktopStore.getState().setSessionFilter("active"); setQuery(""); }}
          onClose={() => setActiveMenu(null)}
        />
      )}

      {activeMenu?.kind === "row" && (
        <SessionRowActionMenu
          session={activeMenu.session} pos={{ top: activeMenu.top, left: activeMenu.left }} locale={locale}
          isPinned={Boolean(sessionMeta[activeMenu.session.id]?.pinned)} isArchived={Boolean(sessionMeta[activeMenu.session.id]?.archived)}
          availableProjects={registeredProjects} menuRef={menuBoxRef}
          onRename={(t) => startInlineEdit("session", t.id, t.cwd, getSessionTitle(t))}
          onTogglePin={(t) => void runAction(() => useDesktopStore.getState().pinSession(t.id))}
          onCompareSplit={(t) => void runAction(() => useDesktopStore.getState().selectSession(t, { split: true }))}
          onOpenTeleport={(t, rect) => setActiveMenu({ kind: "teleport", session: t, ...clampPopoverPosition(rect, 304, 480, true) })}
          onMoveToProject={(t, targetPath) => void runAction(() => useDesktopStore.getState().reassignSession(t.id, targetPath))}
          onExportHtml={(t) => void runAction(() => exportSessionHtmlAndDownload(t.id))}
          onToggleArchive={(t) => { if (sessionMeta[t.id]?.archived) void runAction(() => useDesktopStore.getState().archiveSession(t.id, false)); else void handleSessionExit("archive", t); }}
          onDelete={(t) => void handleSessionExit("delete", t)} onClose={() => setActiveMenu(null)}
        />
      )}

      {activeMenu?.kind === "teleport" && (
        <SessionTeleportPopover session={activeMenu.session} pos={{ top: activeMenu.top, left: activeMenu.left }} cwd={cwd} isZh={isZh} menuRef={menuBoxRef} onClose={() => setActiveMenu(null)} />
      )}

      {activeMenu?.kind === "project" && (
        <ProjectGroupMenu
          group={activeMenu.group} pos={{ top: activeMenu.top, left: activeMenu.left }} isZh={isZh} menuRef={menuBoxRef}
          onSwitchProject={(p) => void runAction(() => useDesktopStore.getState().switchWorkspace(p))}
          onNewSession={(p) => void handleNewSession(p)}
          onStartRename={(g) => startInlineEdit("project", g.key, g.path, g.label)}
          onTogglePin={(g) => void runAction(() => useDesktopStore.getState().updateProject(g.path, { pinned: !g.pinned }))}
          onOpenProjectSettings={(p) => { const s = useDesktopStore.getState(); s.setSettingsSelectedProject(p); s.openSettingsAt("projects"); }}
          onRemoveProject={(p) => void runAction(() => useDesktopStore.getState().removeProject(p))}
          onClose={() => setActiveMenu(null)}
        />
      )}

      {/* 底部全局设置与快捷键速查入口 */}
      <div className="flex items-center gap-1 border-t border-[var(--border-subtle)] p-2">
        <button type="button" onClick={() => useDesktopStore.getState().setSettingsOpen(true)} className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-2.5 text-[12.5px] text-[var(--text-secondary)] transition-all hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] active:scale-[0.985]"><Settings className="h-3.5 w-3.5 text-[var(--text-muted)]" /><span className="truncate">{translate(locale, "settingsLabel")}</span></button>
        <button type="button" data-testid="sidebar-shortcuts-btn" onClick={() => useDesktopStore.getState().setShortcutCheatsheetOpen(true)} title={isZh ? "键盘快捷键速查" : "Keyboard shortcuts"} aria-label={isZh ? "键盘快捷键速查" : "Keyboard shortcuts"} className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"><Keyboard className="h-3.5 w-3.5" /></button>
      </div>
      <WorktreeExitModal open={Boolean(worktreeExitPrompt)} action={worktreeExitPrompt?.action ?? "archive"} session={worktreeExitPrompt?.session ?? null} worktree={worktreeExitPrompt?.worktree ?? null} mainBranch={worktreeExitPrompt ? resolveMainBranch(worktreeExitPrompt.worktrees) : "main"} onRemoveWorktree={worktreeExitPrompt ? (wt, force) => removeSessionWorktree(worktreeExitPrompt.session.cwd, wt, worktreeExitPrompt.worktrees, force) : undefined} onClose={() => setWorktreeExitPrompt(null)} />
      <ProjectCreateModal open={projectModalOpen} initialMode="create" switchOnSuccess onClose={() => setProjectModalOpen(false)} />
    </aside>
  );
};
