import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertCircle,
  Archive,
  ArchiveRestore,
  ArrowLeftRight,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  FolderPlus,
  ListFilter,
  Lock,
  Monitor,
  MoreHorizontal,
  Pencil,
  Pin,
  Plus,
  RefreshCw,
  Search,
  Settings,
  SlidersHorizontal,
  Smartphone,
  SplitSquareHorizontal,
  Trash2,
  Unlock,
  X
} from "lucide-react";
import type {
  BackgroundApprovalItem,
  BackgroundSessionTaskItem,
  DesktopSessionInfo,
  GitWorktreeInfo,
  TeleportLockState,
  TeleportTarget
} from "@shared/protocol";
import { formatShortcutForDisplay } from "@shared/shortcuts";
import { formatElapsedCompact } from "../lib/agent-activity";
import { getDesktopClient } from "../lib/client";
import { translate } from "../lib/i18n";
import {
  orderQuickSwitchSessions,
  readSessionSortBy,
  SESSION_SORT_STORAGE_KEY,
  sortSessionList,
  type SessionSortBy
} from "../lib/session-order";
import {
  BRAND_THEME_META,
  createSpring,
  isReducedMotionActive,
  useSpringIndicator,
  type SpringController
} from "../lib/spring";
import {
  findMainWorktree,
  findSessionWorktree,
  normalizeWorktreePath,
  resolveMainBranch,
  resolveWorktreeExitPlan,
  type WorktreeExitAction
} from "../lib/worktree-exit";
import { useDesktopStore } from "../store/useDesktopStore";
import {
  NerdChatStreamIcon,
  NerdCodeWorkspaceIcon,
  NerdCoworkMeshIcon,
  NerdTerminalIcon
} from "./NerdIcons";
import { ProjectCreateModal } from "./ProjectCreateModal";
import { WorktreeExitModal } from "./WorktreeExitModal";

type ViewSubmenu = "group" | "sort" | "show" | null;

function extractProjectName(cwd: string): string {
  const parts = cwd.split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] ?? (cwd || "workspace");
}

function clampPopoverPosition(
  triggerRect: DOMRect,
  menuWidth: number,
  menuHeight: number,
  preferRightEdge = false
): { top: number; left: number } {
  const margin = 8;
  const maxLeft = Math.max(margin, window.innerWidth - menuWidth - margin);
  const maxTop = Math.max(margin, window.innerHeight - menuHeight - margin);
  const rawLeft = preferRightEdge ? triggerRect.right + 6 : triggerRect.left;
  const rawTop = preferRightEdge ? triggerRect.top : triggerRect.bottom + 4;
  return {
    left: Math.min(maxLeft, Math.max(margin, Math.round(rawLeft))),
    top: Math.min(maxTop, Math.max(margin, Math.round(rawTop)))
  };
}

export const SessionSidebar: React.FC = () => {
  const locale = useDesktopStore((s) => s.locale);
  const shortcuts = useDesktopStore((s) => s.settings.shortcuts);
  const cwd = useDesktopStore((s) => s.cwd);
  const topMode = useDesktopStore((s) => s.topMode);
  const sidebarView = useDesktopStore((s) => s.sidebarView);
  const brandTheme = useDesktopStore((s) => s.brandTheme);
  const sessions = useDesktopStore((s) => s.sessions);
  const activeSessionId = useDesktopStore((s) => s.activeSessionId);
  const splitSessionId = useDesktopStore((s) => s.splitSessionId);
  const sessionMeta = useDesktopStore((s) => s.sessionMeta);
  const sessionFilter = useDesktopStore((s) => s.sessionFilter);
  const sessionGroupBy = useDesktopStore((s) => s.sessionGroupBy);
  const scheduledTasks = useDesktopStore((s) => s.scheduledTasks);
  const approvals = useDesktopStore((s) => s.approvals);
  const backgroundTasks = useDesktopStore((s) => s.backgroundTasks);
  const hubDaemonManaged = useDesktopStore((s) =>
    Boolean(s.settings.system.hubDaemonManaged)
  );

  const setTopMode = useDesktopStore((s) => s.setTopMode);
  const setSidebarView = useDesktopStore((s) => s.setSidebarView);
  const createSession = useDesktopStore((s) => s.createSession);
  const selectSession = useDesktopStore((s) => s.selectSession);
  const refreshBackgroundTasks = useDesktopStore((s) => s.refreshBackgroundTasks);
  const resolveBackgroundApproval = useDesktopStore((s) => s.resolveBackgroundApproval);
  const setSessionFilter = useDesktopStore((s) => s.setSessionFilter);
  const setSessionGroupBy = useDesktopStore((s) => s.setSessionGroupBy);
  const pinSession = useDesktopStore((s) => s.pinSession);
  const archiveSession = useDesktopStore((s) => s.archiveSession);
  const renameSession = useDesktopStore((s) => s.renameSession);
  const deleteSession = useDesktopStore((s) => s.deleteSession);
  const removeWorktree = useDesktopStore((s) => s.removeWorktree);
  const switchWorkspace = useDesktopStore((s) => s.switchWorkspace);
  const setSettingsOpen = useDesktopStore((s) => s.setSettingsOpen);

  const isZh = locale === "zh";
  const [sortBy, setSortBy] = useState<SessionSortBy>(readSessionSortBy);
  const [confirmDeleteSessionId, setConfirmDeleteSessionId] = useState<string | null>(null);
  const [worktreeExitPrompt, setWorktreeExitPrompt] = useState<{
    action: WorktreeExitAction;
    session: DesktopSessionInfo;
    worktree: GitWorktreeInfo;
    worktrees: GitWorktreeInfo[];
  } | null>(null);
  const [showSearch, setShowSearch] = useState(false);
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [bgExpanded, setBgExpanded] = useState(true);
  const [bgNowMs, setBgNowMs] = useState(() => Date.now());
  const [resolvingBgApprovalId, setResolvingBgApprovalId] = useState<string | null>(null);
  const [projectModalOpen, setProjectModalOpen] = useState(false);
  const [exitingSessionIds, setExitingSessionIds] = useState<string[]>([]);
  const [actionError, setActionError] = useState<string | null>(null);
  const exitingSessionsRef = useRef<Set<string>>(new Set());

  const modeBarRef = useRef<HTMLDivElement>(null);
  const modePillRef = useSpringIndicator<"chat" | "code">({
    containerRef: modeBarRef,
    activeKey: topMode,
    itemSelector: (id) => `[data-nav-mode="${id}"]`,
    axis: "x",
    brandTheme,
    enabled: sidebarView === "sessions",
    layoutDeps: [locale]
  });

  // 水银悬停背板同源零 padding 舞台
  const mercuryStageRef = useRef<HTMLDivElement>(null);
  const mercuryPlateRef = useRef<HTMLDivElement>(null);
  const mercurySpringRef = useRef<SpringController | null>(null);
  const mercuryVisibleRef = useRef(false);

  if (!mercurySpringRef.current) {
    mercurySpringRef.current = createSpring((y) => {
      const plate = mercuryPlateRef.current;
      if (plate) {
        plate.style.transform = `translate3d(0, ${y.toFixed(2)}px, 0)`;
      }
    }, BRAND_THEME_META[brandTheme]?.springs.flow);
  }

  useEffect(() => {
    const meta = BRAND_THEME_META[brandTheme] ?? BRAND_THEME_META.obsidian;
    mercurySpringRef.current?.config(meta.springs.flow);
  }, [brandTheme]);

  useEffect(() => {
    return () => {
      mercurySpringRef.current?.destroy();
    };
  }, []);

  const hideMercuryPlate = () => {
    mercuryVisibleRef.current = false;
    if (mercuryPlateRef.current) {
      mercuryPlateRef.current.style.opacity = "0";
    }
  };

  const trackMercuryPlate = (el: HTMLElement, isActive: boolean) => {
    const plate = mercuryPlateRef.current;
    const stage = mercuryStageRef.current;
    if (!plate) return;
    if (isActive || isReducedMotionActive()) {
      hideMercuryPlate();
      return;
    }
    const y = stage
      ? el.getBoundingClientRect().top - stage.getBoundingClientRect().top
      : el.offsetTop;
    const h = el.offsetHeight;
    if (h <= 0) return;
    plate.style.height = `${h}px`;
    const firstShow = !mercuryVisibleRef.current;
    mercuryVisibleRef.current = true;
    plate.style.opacity = "1";
    mercurySpringRef.current?.to(y, firstShow);
  };

  const [viewMenuPos, setViewMenuPos] = useState<{ top: number; left: number } | null>(null);
  const [viewSubmenu, setViewSubmenu] = useState<ViewSubmenu>(null);
  const [rowMenu, setRowMenu] = useState<{
    session: DesktopSessionInfo;
    top: number;
    left: number;
  } | null>(null);
  const [teleportMenu, setTeleportMenu] = useState<{
    session: DesktopSessionInfo;
    top: number;
    left: number;
  } | null>(null);
  const [teleportStatus, setTeleportStatus] = useState<TeleportLockState | null>(null);
  const [teleportLoading, setTeleportLoading] = useState(false);
  const [teleportBusyTarget, setTeleportBusyTarget] = useState<
    TeleportTarget | "release" | null
  >(null);
  const [teleportCommand, setTeleportCommand] = useState("");
  const [teleportCopied, setTeleportCopied] = useState(false);
  const [teleportNotice, setTeleportNotice] = useState<{
    kind: "ok" | "error";
    text: string;
  } | null>(null);

  useEffect(() => {
    setConfirmDeleteSessionId(null);
  }, [rowMenu?.session.id]);

  const [editingSessionId, setEditingSessionId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState("");

  const viewMenuRef = useRef<HTMLDivElement>(null);
  const rowMenuRef = useRef<HTMLDivElement>(null);
  const teleportMenuRef = useRef<HTMLDivElement>(null);
  const teleportEpochRef = useRef(0);
  const teleportCopyTimerRef = useRef<number | null>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    void refreshBackgroundTasks();
    if (typeof window === "undefined") return;
    const onRefresh = () => {
      void refreshBackgroundTasks();
    };
    window.addEventListener("equaxis:ws-reconnected", onRefresh);
    window.addEventListener("focus", onRefresh);
    return () => {
      window.removeEventListener("equaxis:ws-reconnected", onRefresh);
      window.removeEventListener("focus", onRefresh);
    };
  }, [refreshBackgroundTasks, cwd, hubDaemonManaged]);

  const bgActiveSessions = useMemo(
    () =>
      (backgroundTasks?.sessions ?? []).filter(
        (s) => s.isRunning || s.pendingApprovalCount > 0 || s.detached
      ),
    [backgroundTasks]
  );
  const bgPendingApprovals = backgroundTasks?.pendingApprovals ?? [];
  const bgRunningCount = backgroundTasks?.totalRunning ?? 0;
  const bgPendingCount = backgroundTasks?.totalPendingApprovals ?? bgPendingApprovals.length;
  const hasRunningBgSession = bgActiveSessions.some((s) => s.isRunning);

  useEffect(() => {
    if (!hasRunningBgSession) return;
    setBgNowMs(Date.now());
    const timer = window.setInterval(() => {
      setBgNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [hasRunningBgSession]);

  const handleLocateBackgroundSession = async (bgSess: BackgroundSessionTaskItem) => {
    const existing = sessions.find((s) => s.id === bgSess.sessionId);
    if (existing) {
      await selectSession(existing);
      return;
    }
    if (bgSess.cwd && bgSess.cwd !== cwd) {
      await switchWorkspace(bgSess.cwd);
    }
    const afterSwitch = useDesktopStore
      .getState()
      .sessions.find((s) => s.id === bgSess.sessionId);
    if (afterSwitch) {
      await selectSession(afterSwitch);
    }
  };

  const handleSidebarBackgroundApproval = async (
    item: BackgroundApprovalItem,
    decision: "approve" | "deny"
  ) => {
    if (resolvingBgApprovalId) return;
    setResolvingBgApprovalId(item.id);
    try {
      await resolveBackgroundApproval({
        approvalId: item.id,
        decision,
        ...(item.sessionId ? { sessionId: item.sessionId } : {}),
        ...(item.cwd ? { cwd: item.cwd } : {})
      });
    } finally {
      setResolvingBgApprovalId(null);
    }
  };

  const enabledSchedulesCount = scheduledTasks.filter((t) => t.enabled).length;

  useEffect(() => {
    try {
      localStorage.setItem(SESSION_SORT_STORAGE_KEY, sortBy);
    } catch {
      // ignore
    }
  }, [sortBy]);

  useEffect(() => {
    return () => {
      if (teleportCopyTimerRef.current !== null) {
        window.clearTimeout(teleportCopyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!viewMenuPos && !rowMenu && !teleportMenu) return;
    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (viewMenuPos && viewMenuRef.current && !viewMenuRef.current.contains(target)) {
        if (!target?.closest('[data-testid="session-view-menu-btn"]')) {
          setViewMenuPos(null);
          setViewSubmenu(null);
        }
      }
      if (rowMenu && rowMenuRef.current && !rowMenuRef.current.contains(target)) {
        if (!target?.closest('[data-session-more-trigger="true"]')) {
          setRowMenu(null);
        }
      }
      if (
        teleportMenu &&
        teleportMenuRef.current &&
        !teleportMenuRef.current.contains(target)
      ) {
        if (!target?.closest('[data-session-teleport-trigger="true"]')) {
          setTeleportMenu(null);
        }
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setViewMenuPos(null);
        setViewSubmenu(null);
        setRowMenu(null);
        setTeleportMenu(null);
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [viewMenuPos, rowMenu, teleportMenu]);

  useEffect(() => {
    if (editingSessionId) {
      window.requestAnimationFrame(() => {
        renameInputRef.current?.focus();
        renameInputRef.current?.select();
      });
    }
  }, [editingSessionId]);

  const getSessionTitle = (session: DesktopSessionInfo): string => {
    const meta = sessionMeta[session.id];
    return (
      meta?.customName ||
      session.name ||
      session.firstMessage ||
      session.id.slice(0, 8)
    );
  };

  const filteredSessions = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = sessions.filter((session) => {
      const meta = sessionMeta[session.id];
      const archived = Boolean(meta?.archived);
      if (sessionFilter === "archived" ? !archived : archived) {
        return false;
      }
      if (!q) return true;
      const title = (meta?.customName || session.name || session.firstMessage || session.id).toLowerCase();
      const project = extractProjectName(session.cwd).toLowerCase();
      return title.includes(q) || project.includes(q);
    });

    return sortSessionList(list, sessionMeta, sortBy);
  }, [query, sessionFilter, sessionMeta, sessions, sortBy]);

  const quickSlotBySessionId = useMemo(() => {
    const map = new Map<string, number>();
    const ordered = orderQuickSwitchSessions(sessions, sessionMeta, sortBy).slice(0, 9);
    ordered.forEach((session, index) => map.set(session.id, index + 1));
    return map;
  }, [sessionMeta, sessions, sortBy]);

  const groupedSessions = useMemo(() => {
    if (sessionGroupBy === "recent") {
      return [
        {
          key: "__all__",
          label: isZh ? "全部会话" : "Sessions",
          groupCwd: cwd,
          items: filteredSessions
        }
      ];
    }
    const groups = new Map<
      string,
      { key: string; label: string; groupCwd: string; items: DesktopSessionInfo[] }
    >();
    for (const s of filteredSessions) {
      const proj = extractProjectName(s.cwd);
      const existing = groups.get(proj);
      if (existing) {
        existing.items.push(s);
      } else {
        groups.set(proj, { key: proj, label: proj, groupCwd: s.cwd, items: [s] });
      }
    }
    if (groups.size === 0) {
      const fallbackLabel = extractProjectName(cwd);
      return [
        {
          key: fallbackLabel,
          label: fallbackLabel,
          groupCwd: cwd,
          items: []
        }
      ];
    }
    return Array.from(groups.values());
  }, [cwd, filteredSessions, isZh, sessionGroupBy]);

  const handleNewSession = async (targetCwd?: string) => {
    if (creating) return;
    setCreating(true);
    try {
      await createSession(targetCwd ? { cwd: targetCwd } : undefined);
    } finally {
      setCreating(false);
    }
  };

  const commitRename = async (sessionId: string) => {
    const nextTitle = editingTitle.trim();
    setEditingSessionId(null);
    await renameSession(sessionId, nextTitle);
  };

  const buildTeleportCommandPreview = (
    session: DesktopSessionInfo,
    target: TeleportTarget,
    seq?: number
  ): string => {
    const seqPart = typeof seq === "number" ? ` --expected-seq ${seq}` : "";
    const sessionCwd = session.cwd || cwd;
    const cwdPart = sessionCwd
      ? ` --cwd ${/^[A-Za-z0-9_./\\:-]+$/.test(sessionCwd) ? sessionCwd : `"${sessionCwd.replace(/(["$`\\])/g, "\\$1")}"`}`
      : "";
    return `equaxis teleport ${session.id} --to ${target}${seqPart}${cwdPart}`;
  };

  const copyCommandText = async (text: string): Promise<boolean> => {
    if (!text) return false;
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        setTeleportCopied(true);
        if (teleportCopyTimerRef.current !== null) {
          window.clearTimeout(teleportCopyTimerRef.current);
        }
        teleportCopyTimerRef.current = window.setTimeout(() => {
          setTeleportCopied(false);
        }, 1800);
        return true;
      }
    } catch {
      // 剪贴板权限受限时静默降级为展示命令文本供手动复制
    }
    return false;
  };

  const refreshTeleportStatus = async (session: DesktopSessionInfo) => {
    const api = getDesktopClient();
    if (typeof api.sessionTeleportStatus !== "function") return;
    const epoch = ++teleportEpochRef.current;
    setTeleportLoading(true);
    try {
      const next = await api.sessionTeleportStatus({ sessionId: session.id });
      if (teleportEpochRef.current !== epoch) return;
      setTeleportStatus(next);
      setTeleportCommand(buildTeleportCommandPreview(session, "cli", next.seq));
    } catch (err) {
      if (teleportEpochRef.current !== epoch) return;
      setTeleportNotice({
        kind: "error",
        text: err instanceof Error ? err.message : String(err)
      });
    } finally {
      if (teleportEpochRef.current === epoch) {
        setTeleportLoading(false);
      }
    }
  };

  const openTeleportPanel = (session: DesktopSessionInfo, rect: DOMRect) => {
    setViewMenuPos(null);
    setViewSubmenu(null);
    setRowMenu(null);
    setTeleportNotice(null);
    setTeleportCopied(false);
    setTeleportStatus(null);
    setTeleportCommand(buildTeleportCommandPreview(session, "cli"));
    setTeleportMenu({
      session,
      ...clampPopoverPosition(rect, 304, 480, true)
    });
    void refreshTeleportStatus(session);
  };

  const formatTeleportHolderLabel = (target: TeleportTarget | null): string => {
    switch (target) {
      case "cli":
        return "CLI";
      case "companion":
        return "Companion Worker";
      case "pwa":
        return isZh ? "手机 PWA" : "Mobile PWA";
      case "desktop":
        return "Desktop";
      default:
        return isZh ? "空闲" : "Unlocked";
    }
  };

  const handleTeleportTarget = async (target: TeleportTarget) => {
    if (!teleportMenu || teleportBusyTarget) return;
    const api = getDesktopClient();
    if (typeof api.sessionTeleport !== "function") return;
    const targetSession = teleportMenu.session;
    setTeleportBusyTarget(target);
    setTeleportNotice(null);
    setTeleportCopied(false);
    try {
      const res = await api.sessionTeleport({
        sessionId: targetSession.id,
        target,
        cwd: targetSession.cwd || cwd || undefined,
        sessionFile: targetSession.path || undefined,
        expectedSeq: teleportStatus?.seq
      });
      setTeleportStatus(res.lock);
      setTeleportCommand(res.command || buildTeleportCommandPreview(targetSession, target, res.seq));
      if (!res.ok) {
        setTeleportNotice({
          kind: "error",
          text:
            res.error ||
            (isZh
              ? "接力 seq 冲突，已同步最新锁状态"
              : "Teleport sequence conflict; refreshed lock state")
        });
        return;
      }
      if (target === "cli" && res.command) {
        await copyCommandText(res.command);
      }
      setTeleportNotice({
        kind: "ok",
        text: isZh
          ? `已接力至 ${formatTeleportHolderLabel(target)} (seq #${res.seq})`
          : `Teleported to ${formatTeleportHolderLabel(target)} (seq #${res.seq})`
      });
    } catch (err) {
      setTeleportNotice({
        kind: "error",
        text: err instanceof Error ? err.message : String(err)
      });
    } finally {
      setTeleportBusyTarget(null);
    }
  };

  const handleTeleportRelease = async () => {
    if (!teleportMenu || teleportBusyTarget) return;
    const api = getDesktopClient();
    if (typeof api.sessionTeleportRelease !== "function") return;
    const targetSession = teleportMenu.session;
    setTeleportBusyTarget("release");
    setTeleportNotice(null);
    try {
      const res = await api.sessionTeleportRelease({
        sessionId: targetSession.id,
        expectedSeq: teleportStatus?.seq,
        force: true
      });
      setTeleportStatus(res.lock);
      setTeleportCommand(buildTeleportCommandPreview(targetSession, "cli", res.seq));
      if (!res.ok) {
        setTeleportNotice({
          kind: "error",
          text:
            res.error ||
            (isZh
              ? "释放锁发生 seq 冲突，已刷新状态"
              : "Release failed due to sequence conflict")
        });
        return;
      }
      setTeleportNotice({
        kind: "ok",
        text: res.released
          ? isZh
            ? `接力锁已释放 (seq #${res.seq})`
            : `Teleport lock released (seq #${res.seq})`
          : isZh
            ? "当前会话未持有接力锁"
            : "No active teleport lock"
      });
    } catch (err) {
      setTeleportNotice({
        kind: "error",
        text: err instanceof Error ? err.message : String(err)
      });
    } finally {
      setTeleportBusyTarget(null);
    }
  };

  const executeSessionExitAction = async (
    action: WorktreeExitAction,
    sessionId: string
  ) => {
    if (action === "archive") {
      await archiveSession(sessionId, true);
    } else {
      await deleteSession(sessionId);
    }
  };

  const removeSessionWorktree = async (
    sessionCwd: string,
    wt: GitWorktreeInfo,
    allWorktrees: readonly GitWorktreeInfo[],
    force: boolean
  ) => {
    const currentStoreCwd = useDesktopStore.getState().cwd;
    const mainWt = findMainWorktree(allWorktrees);
    const anyMainWt = allWorktrees.find((w) => w.isMain) ?? null;
    const normWt = normalizeWorktreePath(wt.path);
    const normStoreCwd = normalizeWorktreePath(currentStoreCwd);

    // 若当前活跃工作区正是即将移除的 Worktree，先切回主工作树避免 Windows 目录句柄占用导致移除失败
    if (normStoreCwd === normWt && mainWt && normalizeWorktreePath(mainWt.path) !== normWt) {
      await switchWorkspace(mainWt.path);
      await removeWorktree(wt.path, force);
      return;
    }

    // 若当前活跃工作区位于同一仓库的其他目录，直接通过 store action 移除并同步刷新工作树状态
    if (
      normStoreCwd !== normWt &&
      allWorktrees.some((w) => normalizeWorktreePath(w.path) === normStoreCwd)
    ) {
      await removeWorktree(wt.path, force);
      return;
    }

    // 待退出会话属于其他仓库时，以该仓库主目录作为 cwd 调用移除 RPC，避免意外切换当前工作区
    await getDesktopClient().gitWorktreeRemove({
      cwd: mainWt?.path ?? anyMainWt?.path ?? sessionCwd,
      worktreePath: wt.path,
      force
    });
  };

  const handleSessionExit = async (
    action: WorktreeExitAction,
    session: DesktopSessionInfo
  ) => {
    if (exitingSessionsRef.current.has(session.id)) return;
    exitingSessionsRef.current.add(session.id);
    setActionError(null);
    setExitingSessionIds((prev) => (prev.includes(session.id) ? prev : [...prev, session.id]));
    try {
      if (!session.cwd) {
        await executeSessionExitAction(action, session.id);
        return;
      }

      const worktrees = await getDesktopClient()
        .gitWorktrees({ cwd: session.cwd })
        .catch(() => [] as GitWorktreeInfo[]);
      const matchedWorktree = findSessionWorktree(session.cwd, worktrees);
      const plan = resolveWorktreeExitPlan(action, matchedWorktree);

      if (plan === "none" || !matchedWorktree) {
        await executeSessionExitAction(action, session.id);
        return;
      }

      if (plan === "auto-clean") {
        try {
          await removeSessionWorktree(session.cwd, matchedWorktree, worktrees, false);
        } catch {
          const refreshed = await getDesktopClient()
            .gitWorktrees({ cwd: session.cwd })
            .catch(() => [] as GitWorktreeInfo[]);
          const latestWt = findSessionWorktree(session.cwd, refreshed);
          if (latestWt) {
            setWorktreeExitPrompt({
              action,
              session,
              worktree: latestWt,
              worktrees: refreshed
            });
            return;
          }
        }
        await executeSessionExitAction(action, session.id);
        return;
      }

      setWorktreeExitPrompt({
        action,
        session,
        worktree: matchedWorktree,
        worktrees
      });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      exitingSessionsRef.current.delete(session.id);
      setExitingSessionIds((prev) => prev.filter((id) => id !== session.id));
    }
  };

  const isDefaultView =
    sessionGroupBy === "project" &&
    sortBy === "updated" &&
    sessionFilter === "active" &&
    !showSearch &&
    query === "" &&
    Object.values(collapsedGroups).every((v) => !v);

  return (
    <aside className="flex h-full w-full flex-col overflow-hidden border-r border-[var(--border-subtle)] bg-[var(--bg-sidebar)] select-none">
      {/* Top Mode Switcher: [ Chat | Code ] (10px/6px 同心物理弹簧胶囊) */}
      <div className="border-b border-[var(--border-subtle)] px-2.5 pt-2.5 pb-2">
        <div
          ref={modeBarRef}
          role="tablist"
          aria-label="Workspace mode"
          className="relative grid grid-cols-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-[3px]"
        >
          <div
            ref={modePillRef}
            aria-hidden="true"
            className="eq-spring-pill pointer-events-none absolute top-[3px] bottom-[3px] left-0 rounded-md opacity-0 transition-opacity duration-150"
          />
          {(
            [
              { id: "chat" as const, labelKey: "navChat" as const, icon: NerdChatStreamIcon },
              { id: "code" as const, labelKey: "navCode" as const, icon: NerdCodeWorkspaceIcon }
            ] as const
          ).map((item) => {
            const Icon = item.icon;
            const active = sidebarView === "sessions" && topMode === item.id;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                data-nav-mode={item.id}
                aria-selected={active}
                onClick={() => setTopMode(item.id)}
                className={`relative z-10 flex h-7 items-center justify-center gap-1.5 rounded-md text-[12px] font-medium transition-colors active:scale-[0.96] ${
                  active
                    ? "font-semibold text-[var(--text-primary)]"
                    : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Icon
                  className={`h-3.5 w-3.5 ${
                    active ? "text-[var(--accent-primary)]" : "text-[var(--text-muted)]"
                  }`}
                />
                <span>{translate(locale, item.labelKey)}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Top Action Block: New session + New/Open project, Cowork, Scheduled, Customize */}
      <div className="space-y-1 border-b border-[var(--border-subtle)] p-2.5">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => void handleNewSession()}
            disabled={creating}
            className="flex h-8 min-w-0 flex-1 items-center justify-between rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 px-2.5 text-[12.5px] font-medium text-[var(--text-primary)] transition-all hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)] active:scale-[0.985] disabled:opacity-60"
          >
            <span className="flex items-center gap-2 truncate">
              <span className="flex h-4.5 w-4.5 shrink-0 items-center justify-center rounded-md bg-[var(--accent-soft)] text-[var(--accent-primary)]">
                <Plus className="h-3 w-3 stroke-[2.25]" />
              </span>
              <span className="truncate">{translate(locale, "newSession")}</span>
            </span>
            {formatShortcutForDisplay(shortcuts.newSession) && (
              <kbd className="rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono text-[9.5px] text-[var(--text-muted)]">
                {formatShortcutForDisplay(shortcuts.newSession)}
              </kbd>
            )}
          </button>

          <button
            type="button"
            data-testid="sidebar-new-project-btn"
            title={isZh ? "新建或打开项目" : "New or open project"}
            aria-label={isZh ? "新建或打开项目" : "New or open project"}
            onClick={() => setProjectModalOpen(true)}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 text-[var(--text-secondary)] transition-all hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)] hover:text-[var(--accent-primary)] active:scale-[0.96]"
          >
            <FolderPlus className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="space-y-0.5 pt-1">
          <button
            type="button"
            onClick={() => setSidebarView(sidebarView === "cowork" ? "sessions" : "cowork")}
            className={`flex h-8 w-full items-center justify-between rounded-md px-2.5 text-[12.5px] transition-all active:scale-[0.985] ${
              sidebarView === "cowork"
                ? "eq-active-anchor bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
          >
            <span className="flex items-center gap-2">
              <NerdCoworkMeshIcon
                className={`h-3.5 w-3.5 ${
                  sidebarView === "cowork"
                    ? "text-[var(--accent-primary)]"
                    : "text-[var(--text-muted)]"
                }`}
              />
              <span>{translate(locale, "navCowork")}</span>
            </span>
            {approvals.length > 0 && (
              <span className="tabular-nums rounded-full bg-[var(--status-warn-soft)] px-1.5 py-0.2 font-mono text-[10px] font-medium text-[var(--status-warn)]">
                {approvals.length}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setSidebarView(sidebarView === "scheduled" ? "sessions" : "scheduled")}
            className={`flex h-8 w-full items-center justify-between rounded-md px-2.5 text-[12.5px] transition-all active:scale-[0.985] ${
              sidebarView === "scheduled"
                ? "eq-active-anchor bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
          >
            <span className="flex items-center gap-2">
              <Clock
                className={`h-3.5 w-3.5 ${
                  sidebarView === "scheduled"
                    ? "text-[var(--accent-primary)]"
                    : "text-[var(--text-muted)]"
                }`}
              />
              <span>{translate(locale, "navScheduled")}</span>
            </span>
            {enabledSchedulesCount > 0 && (
              <span className="tabular-nums rounded-full bg-[var(--bg-surface)] px-1.5 py-0.2 font-mono text-[10px] text-[var(--text-muted)]">
                {enabledSchedulesCount}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setSidebarView(sidebarView === "customize" ? "sessions" : "customize")}
            className={`flex h-8 w-full items-center justify-between rounded-md px-2.5 text-[12.5px] transition-all active:scale-[0.985] ${
              sidebarView === "customize"
                ? "eq-active-anchor bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
          >
            <span className="flex items-center gap-2">
              <SlidersHorizontal
                className={`h-3.5 w-3.5 ${
                  sidebarView === "customize"
                    ? "text-[var(--accent-primary)]"
                    : "text-[var(--text-muted)]"
                }`}
              />
              <span>{translate(locale, "navCustomize")}</span>
            </span>
          </button>
        </div>
      </div>

      {/* Compact Background Tasks & Windowless Quick Approvals */}
      {(bgActiveSessions.length > 0 || bgPendingApprovals.length > 0 || hubDaemonManaged) && (
        <div
          data-testid="sidebar-background-tasks"
          className="border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]/45 px-2.5 py-2"
        >
          <div className="flex items-center justify-between gap-1.5">
            <button
              type="button"
              onClick={() => setBgExpanded((v) => !v)}
              className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-[11.5px] font-medium text-[var(--text-primary)]"
            >
              <span
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                  bgRunningCount > 0
                    ? "animate-pulse bg-[var(--accent-primary)]"
                    : bgPendingCount > 0
                      ? "bg-[var(--status-warn)]"
                      : "bg-[var(--text-muted)]"
                }`}
              />
              <span className="truncate">{isZh ? "后台任务" : "Background"}</span>
              {(backgroundTasks?.managedByHub || hubDaemonManaged) && (
                <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1 py-0.2 font-mono text-[9.5px] text-[var(--text-muted)]">
                  Hub
                </span>
              )}
            </button>
            <div className="flex shrink-0 items-center gap-1">
              {bgRunningCount > 0 && (
                <span
                  data-testid="sidebar-bg-running-count"
                  className="tabular-nums rounded-full bg-[var(--accent-soft)] px-1.5 py-0.2 font-mono text-[10px] font-medium text-[var(--accent-primary)]"
                >
                  {isZh ? `运行 ${bgRunningCount}` : `${bgRunningCount} run`}
                </span>
              )}
              {bgPendingCount > 0 && (
                <span
                  data-testid="sidebar-bg-pending-count"
                  className="tabular-nums rounded-full bg-[var(--status-warn-soft)] px-1.5 py-0.2 font-mono text-[10px] font-medium text-[var(--status-warn)]"
                >
                  {isZh ? `审批 ${bgPendingCount}` : `${bgPendingCount} apr`}
                </span>
              )}
              {(bgActiveSessions.length > 0 || bgPendingApprovals.length > 0) && (
                <button
                  type="button"
                  onClick={() => setBgExpanded((v) => !v)}
                  aria-label={isZh ? "展开或折叠后台任务" : "Toggle background tasks"}
                  className="rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  {bgExpanded ? (
                    <ChevronDown className="h-3 w-3" />
                  ) : (
                    <ChevronRight className="h-3 w-3" />
                  )}
                </button>
              )}
            </div>
          </div>

          {bgExpanded && (bgActiveSessions.length > 0 || bgPendingApprovals.length > 0) && (
            <div className="mt-1.5 space-y-1">
              {bgActiveSessions.slice(0, 4).map((bgSess) => {
                const matched = sessions.find((s) => s.id === bgSess.sessionId);
                const label = matched
                  ? getSessionTitle(matched)
                  : bgSess.name?.trim() || bgSess.sessionId.slice(0, 8);
                const startedTs = Date.parse(bgSess.startedAt || "");
                const liveElapsedMs =
                  bgSess.isRunning && Number.isFinite(startedTs)
                    ? Math.max(bgSess.elapsedMs, bgNowMs - startedTs)
                    : bgSess.elapsedMs;
                return (
                  <button
                    key={bgSess.sessionId}
                    type="button"
                    data-testid={`sidebar-bg-session-${bgSess.sessionId}`}
                    onClick={() => void handleLocateBackgroundSession(bgSess)}
                    title={bgSess.cwd || label}
                    className="flex w-full items-center justify-between gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)]/75 px-2 py-1 text-left text-[11px] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                  >
                    <span className="flex min-w-0 flex-1 items-center gap-1.5">
                      <span
                        className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                          bgSess.pendingApprovalCount > 0
                            ? "bg-[var(--status-warn)]"
                            : bgSess.isRunning
                              ? "animate-pulse bg-[var(--accent-primary)]"
                              : "bg-[var(--text-muted)]"
                        }`}
                      />
                      <span className="truncate">{label}</span>
                      {bgSess.detached && (
                        <span className="shrink-0 font-mono text-[9.5px] text-[var(--text-muted)]">
                          detach
                        </span>
                      )}
                    </span>
                    <span className="tabular-nums shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                      {formatElapsedCompact(liveElapsedMs)}
                    </span>
                  </button>
                );
              })}

              {bgPendingApprovals.slice(0, 4).map((item) => {
                const busy = resolvingBgApprovalId === item.id;
                return (
                  <div
                    key={`${item.sessionId}-${item.id}`}
                    data-testid={`sidebar-bg-approval-${item.id}`}
                    className="rounded-md border border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)]/45 px-2 py-1.5 text-[11px]"
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="truncate font-medium text-[var(--text-primary)]">
                        {item.toolName}
                      </span>
                      {item.sessionId && (
                        <button
                          type="button"
                          onClick={() => {
                            const target = bgActiveSessions.find(
                              (s) => s.sessionId === item.sessionId
                            );
                            if (target) {
                              void handleLocateBackgroundSession(target);
                            }
                          }}
                          className="shrink-0 font-mono text-[9.5px] text-[var(--accent-primary)] hover:underline"
                        >
                          {item.sessionId.slice(0, 6)}
                        </button>
                      )}
                    </div>
                    {item.summary && (
                      <div className="mt-0.5 truncate text-[10.5px] text-[var(--text-secondary)]">
                        {item.summary}
                      </div>
                    )}
                    <div className="mt-1.5 flex items-center gap-1.5">
                      <button
                        type="button"
                        data-testid={`sidebar-bg-approve-${item.id}`}
                        disabled={resolvingBgApprovalId !== null}
                        onClick={() => void handleSidebarBackgroundApproval(item, "approve")}
                        className="flex-1 rounded bg-[var(--accent-primary)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--accent-ink)] transition-opacity hover:opacity-90 disabled:opacity-50"
                      >
                        {busy ? "..." : isZh ? "✓ 批准" : "✓ Approve"}
                      </button>
                      <button
                        type="button"
                        data-testid={`sidebar-bg-deny-${item.id}`}
                        disabled={resolvingBgApprovalId !== null}
                        onClick={() => void handleSidebarBackgroundApproval(item, "deny")}
                        className="flex-1 rounded border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-50"
                      >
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

      {/* Optional On-Demand Filter Input (hidden unless enabled in View Menu) */}
      {showSearch && (
        <div className="border-b border-[var(--border-subtle)] px-2.5 py-1.5">
          <div className="relative flex items-center">
            <Search className="pointer-events-none absolute left-2 h-3 w-3 text-[var(--text-muted)]" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={isZh ? "搜索会话名称..." : "Filter sessions..."}
              autoFocus
              className="h-7 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-input)] pr-6 pl-6.5 text-[11.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
            />
            <button
              type="button"
              onClick={() => {
                setQuery("");
                setShowSearch(false);
              }}
              aria-label={isZh ? "关闭搜索" : "Close search"}
              className="absolute right-1.5 rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        </div>
      )}

      {/* Compact Single-Line Grouped Session List with Zero-Padding 水银悬停舞台 */}
      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
        {actionError && (
          <div
            data-testid="sidebar-action-error"
            className="mb-2 flex items-start gap-1.5 rounded-lg border border-red-500/35 bg-red-500/10 px-2.5 py-1.5 text-[11px] text-red-500"
          >
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 flex-1 break-all">{actionError}</span>
            <button
              type="button"
              onClick={() => setActionError(null)}
              aria-label={isZh ? "关闭提示" : "Dismiss"}
              className="shrink-0 rounded p-0.5 hover:bg-red-500/15"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        )}
        <div
          ref={mercuryStageRef}
          onPointerLeave={hideMercuryPlate}
          className="relative"
        >
          <div
            ref={mercuryPlateRef}
            aria-hidden="true"
            className="eq-mercury-plate pointer-events-none absolute top-0 right-0 left-0 rounded-md opacity-0 transition-opacity duration-150"
          />
          <div className="space-y-2.5">
            {groupedSessions.map((group, groupIdx) => {
              const isCollapsed = Boolean(collapsedGroups[group.key]);
              return (
                <div key={group.key} className="space-y-0.5">
                  {/* Group Header Row: Folder/Group dropdown on left; Filter & + on right (first group) */}
                  <div className="relative z-10 flex h-7 items-center justify-between gap-1 rounded-md px-2 text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]/50">
                    <button
                      type="button"
                      onClick={() =>
                        setCollapsedGroups((prev) => ({
                          ...prev,
                          [group.key]: !prev[group.key]
                        }))
                      }
                      className="flex min-w-0 flex-1 items-center gap-1 text-left font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      <span className="truncate">{group.label}</span>
                      {isCollapsed ? (
                        <ChevronRight className="h-3.5 w-3.5 shrink-0 opacity-65" />
                      ) : (
                        <ChevronDown className="h-3.5 w-3.5 shrink-0 opacity-65" />
                      )}
                    </button>

                    {groupIdx === 0 && (
                      <div className="flex shrink-0 items-center gap-0.5">
                        <button
                          type="button"
                          data-testid="session-view-menu-btn"
                          aria-haspopup="menu"
                          aria-expanded={Boolean(viewMenuPos)}
                          title={isZh ? "分组与排序选项" : "View & filter options"}
                          onClick={(e) => {
                            if (viewMenuPos) {
                              setViewMenuPos(null);
                              setViewSubmenu(null);
                              return;
                            }
                            const rect = e.currentTarget.getBoundingClientRect();
                            setRowMenu(null);
                            setViewSubmenu(null);
                            setViewMenuPos(clampPopoverPosition(rect, 232, 260, true));
                          }}
                          className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors ${
                            viewMenuPos || sessionFilter === "archived" || showSearch
                              ? "bg-[var(--bg-elevated)] text-[var(--text-primary)]"
                              : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                          }`}
                        >
                          <ListFilter className="h-3.5 w-3.5" />
                        </button>

                        <button
                          type="button"
                          data-testid="session-quick-new-btn"
                          disabled={creating}
                          title={translate(locale, "newSession")}
                          onClick={() => void handleNewSession(group.groupCwd)}
                          className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
                        >
                          <Plus className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    )}
                  </div>

                  {/* Single-line session rows */}
                  {!isCollapsed &&
                    (group.items.length === 0 ? (
                      <div className="relative z-10 px-2.5 py-4 text-center text-[11.5px] text-[var(--text-muted)]">
                        {sessions.length === 0
                          ? translate(locale, "noSessions")
                          : translate(locale, "noSessionsFiltered")}
                      </div>
                    ) : (
                      group.items.map((session) => {
                        const meta = sessionMeta[session.id];
                        const isPinned = Boolean(meta?.pinned);
                        const isExiting = exitingSessionIds.includes(session.id);
                        const isActive =
                          sidebarView === "sessions" && session.id === activeSessionId;
                        const isSplit = session.id === splitSessionId;
                        const title = getSessionTitle(session);
                        const isEditing = editingSessionId === session.id;
                        const isRowMenuOpen = rowMenu?.session.id === session.id;
                        const isTeleportMenuOpen = teleportMenu?.session.id === session.id;
                        const quickSlot =
                          sessionFilter === "archived"
                            ? undefined
                            : quickSlotBySessionId.get(session.id);
                        const rowTooltip = quickSlot
                          ? `${title} (${formatShortcutForDisplay(`Mod+Alt+${quickSlot}`)})`
                          : title;

                        return (
                          <div
                            key={session.id}
                            data-testid={`session-row-${session.id}`}
                            role="button"
                            tabIndex={0}
                            title={rowTooltip}
                            onPointerEnter={(e) => trackMercuryPlate(e.currentTarget, isActive)}
                            onClick={(e) => {
                              if (isEditing) return;
                              const isSplitClick = e.ctrlKey || e.metaKey;
                              void selectSession(
                                session,
                                isSplitClick ? { split: true } : undefined
                              );
                            }}
                            onKeyDown={(e) => {
                              if (isEditing) return;
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                void selectSession(
                                  session,
                                  e.ctrlKey || e.metaKey ? { split: true } : undefined
                                );
                              }
                            }}
                            className={`group relative z-10 flex h-8 cursor-pointer items-center justify-between gap-1.5 rounded-md px-2.5 text-[12.5px] transition-all active:scale-[0.985] ${
                              isExiting ? "pointer-events-none opacity-55" : ""
                            } ${
                              isActive
                                ? "eq-active-anchor bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                                : isSplit
                                  ? "bg-[var(--status-warn-soft)] font-medium text-[var(--text-primary)]"
                                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                            }`}
                          >
                          <div className="flex min-w-0 flex-1 items-center gap-1.5">
                            {session.isRunning && (
                              <span
                                title={translate(locale, "sessionRunning")}
                                className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-[var(--accent-primary)]"
                              />
                            )}
                            {isEditing ? (
                              <input
                                ref={renameInputRef}
                                value={editingTitle}
                                onChange={(e) => setEditingTitle(e.target.value)}
                                onClick={(e) => e.stopPropagation()}
                                onBlur={() => void commitRename(session.id)}
                                onKeyDown={(e) => {
                                  e.stopPropagation();
                                  if (e.key === "Enter") {
                                    void commitRename(session.id);
                                  } else if (e.key === "Escape") {
                                    setEditingSessionId(null);
                                  }
                                }}
                                className="h-6 min-w-0 flex-1 rounded border border-[var(--accent-primary)] bg-[var(--bg-input)] px-1.5 text-[12px] text-[var(--text-primary)] outline-none"
                              />
                            ) : (
                              <span className="truncate">{title}</span>
                            )}
                          </div>

                          {!isEditing && (
                            <div className="flex shrink-0 items-center gap-0.5">
                              {isExiting && (
                                <span className="mr-1 rounded bg-red-500/12 px-1 py-0.5 text-[10px] font-medium text-red-400">
                                  {isZh ? "删除中…" : "Deleting…"}
                                </span>
                              )}
                              {isSplit && (
                                <SplitSquareHorizontal className="h-3 w-3 text-[var(--status-warn)]" />
                              )}
                              {isPinned && !isRowMenuOpen && !isTeleportMenuOpen && (
                                <Pin className="h-2.5 w-2.5 text-[var(--accent-primary)] group-hover:hidden" />
                              )}
                              <button
                                type="button"
                                data-session-teleport-trigger="true"
                                data-testid={`session-teleport-btn-${session.id}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  if (isTeleportMenuOpen) {
                                    setTeleportMenu(null);
                                    return;
                                  }
                                  openTeleportPanel(session, e.currentTarget.getBoundingClientRect());
                                }}
                                title={isZh ? "跨端接力 / Teleport" : "Teleport session"}
                                className={`flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] transition-opacity hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)] ${
                                  isTeleportMenuOpen
                                    ? "bg-[var(--bg-surface)] text-[var(--accent-primary)] opacity-100"
                                    : isActive || isRowMenuOpen
                                      ? "opacity-75 group-hover:opacity-100"
                                      : "opacity-0 group-hover:opacity-100"
                                }`}
                              >
                                <ArrowLeftRight className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                data-session-more-trigger="true"
                                data-testid={`session-more-btn-${session.id}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  if (isRowMenuOpen) {
                                    setRowMenu(null);
                                    return;
                                  }
                                  const rect = e.currentTarget.getBoundingClientRect();
                                  setViewMenuPos(null);
                                  setViewSubmenu(null);
                                  setTeleportMenu(null);
                                  setRowMenu({
                                    session,
                                    ...clampPopoverPosition(rect, 168, 224, true)
                                  });
                                }}
                                title={isZh ? "更多操作" : "More actions"}
                                className={`flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] transition-opacity hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)] ${
                                  isActive || isRowMenuOpen
                                    ? "opacity-100"
                                    : "opacity-0 group-hover:opacity-100"
                                }`}
                              >
                                <MoreHorizontal className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })
                  ))}
              </div>
            );
          })}
          </div>
        </div>
      </div>

      {/* Fixed Popup View / Filter Menu */}
      {viewMenuPos &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={viewMenuRef}
          data-testid="session-view-menu"
          role="menu"
          style={{
            top: viewMenuPos.top,
            left: viewMenuPos.left,
            boxShadow: "var(--shadow-popover)"
          }}
          className="eq-modal-enter fixed z-50 w-58 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5 text-[12.5px] text-[var(--text-primary)]"
        >
          {/* Group by */}
          <button
            type="button"
            onClick={() => setViewSubmenu((v) => (v === "group" ? null : "group"))}
            className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)]"
          >
            <span>{isZh ? "分组" : "Group by"}</span>
            <span className="flex items-center gap-1 text-[11.5px] text-[var(--text-muted)]">
              <span>
                {sessionGroupBy === "project"
                  ? isZh
                    ? "文件夹"
                    : "Folder"
                  : isZh
                    ? "不分组"
                    : "None"}
              </span>
              <ChevronRight
                className={`h-3.5 w-3.5 transition-transform ${
                  viewSubmenu === "group" ? "rotate-90" : ""
                }`}
              />
            </span>
          </button>
          {viewSubmenu === "group" && (
            <div className="my-0.5 space-y-0.5 rounded-lg bg-[var(--bg-canvas)]/70 p-1">
              {(
                [
                  { id: "project", label: isZh ? "文件夹" : "Folder" },
                  { id: "recent", label: isZh ? "不分组" : "None" }
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => {
                    setSessionGroupBy(opt.id);
                    setViewSubmenu(null);
                  }}
                  className="flex w-full items-center justify-between rounded-md px-2 py-1 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <span>{opt.label}</span>
                  {sessionGroupBy === opt.id && (
                    <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                  )}
                </button>
              ))}
            </div>
          )}

          {/* Sort by */}
          <button
            type="button"
            onClick={() => setViewSubmenu((v) => (v === "sort" ? null : "sort"))}
            className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)]"
          >
            <span>{isZh ? "排序" : "Sort by"}</span>
            <span className="flex items-center gap-1 text-[11.5px] text-[var(--text-muted)]">
              <span>
                {sortBy === "updated"
                  ? isZh
                    ? "最近更新"
                    : "Last updated"
                  : sortBy === "created"
                    ? isZh
                      ? "创建时间"
                      : "Created"
                    : isZh
                      ? "名称"
                      : "Name"}
              </span>
              <ChevronRight
                className={`h-3.5 w-3.5 transition-transform ${
                  viewSubmenu === "sort" ? "rotate-90" : ""
                }`}
              />
            </span>
          </button>
          {viewSubmenu === "sort" && (
            <div className="my-0.5 space-y-0.5 rounded-lg bg-[var(--bg-canvas)]/70 p-1">
              {(
                [
                  { id: "updated", label: isZh ? "最近更新" : "Last updated" },
                  { id: "created", label: isZh ? "创建时间" : "Created" },
                  { id: "name", label: isZh ? "名称" : "Name" }
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => {
                    setSortBy(opt.id);
                    setViewSubmenu(null);
                  }}
                  className="flex w-full items-center justify-between rounded-md px-2 py-1 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <span>{opt.label}</span>
                  {sortBy === opt.id && (
                    <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                  )}
                </button>
              ))}
            </div>
          )}

          {/* Show */}
          <button
            type="button"
            onClick={() => setViewSubmenu((v) => (v === "show" ? null : "show"))}
            className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)]"
          >
            <span>{isZh ? "显示" : "Show"}</span>
            <ChevronRight
              className={`h-3.5 w-3.5 text-[var(--text-muted)] transition-transform ${
                viewSubmenu === "show" ? "rotate-90" : ""
              }`}
            />
          </button>
          {viewSubmenu === "show" && (
            <div className="my-0.5 space-y-0.5 rounded-lg bg-[var(--bg-canvas)]/70 p-1">
              <button
                type="button"
                onClick={() => setSessionFilter("active")}
                className="flex w-full items-center justify-between rounded-md px-2 py-1 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <span>{isZh ? "活跃会话" : "Active"}</span>
                {sessionFilter === "active" && (
                  <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                )}
              </button>
              <button
                type="button"
                onClick={() => setSessionFilter("archived")}
                className="flex w-full items-center justify-between rounded-md px-2 py-1 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <span>{isZh ? "已归档" : "Archived"}</span>
                {sessionFilter === "archived" && (
                  <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                )}
              </button>
              <button
                type="button"
                onClick={() => setShowSearch((v) => !v)}
                className="flex w-full items-center justify-between rounded-md px-2 py-1 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <span>{isZh ? "搜索栏" : "Search bar"}</span>
                {showSearch && (
                  <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                )}
              </button>
            </div>
          )}

          <div className="my-1 h-px bg-[var(--border-subtle)]" />

          <button
            type="button"
            disabled={isDefaultView}
            onClick={() => {
              setSessionGroupBy("project");
              setSortBy("updated");
              setSessionFilter("active");
              setShowSearch(false);
              setQuery("");
              setCollapsedGroups({});
              setViewMenuPos(null);
              setViewSubmenu(null);
            }}
            className="flex w-full items-center rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)] disabled:cursor-default disabled:text-[var(--text-muted)] disabled:hover:bg-transparent"
          >
            {isZh ? "恢复默认" : "Reset to defaults"}
          </button>

          <button
            type="button"
            onClick={() => {
              setCollapsedGroups({});
              setSessionFilter("active");
              setQuery("");
              setViewMenuPos(null);
              setViewSubmenu(null);
            }}
            className="flex w-full items-center rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)]"
          >
            {isZh ? "查看全部" : "View all"}
          </button>
          </div>,
          document.body
        )}

      {/* Fixed Row More Actions Popover */}
      {rowMenu &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={rowMenuRef}
          data-testid="session-row-menu"
          role="menu"
          style={{
            top: rowMenu.top,
            left: rowMenu.left,
            boxShadow: "var(--shadow-popover)"
          }}
          className="eq-modal-enter fixed z-50 w-42 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5 text-[12.5px] text-[var(--text-primary)]"
        >
          <button
            type="button"
            onClick={() => {
              const target = rowMenu.session;
              setRowMenu(null);
              setEditingSessionId(target.id);
              setEditingTitle(getSessionTitle(target));
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)]"
          >
            <Pencil className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
            <span>{isZh ? "重命名" : "Rename"}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              const sid = rowMenu.session.id;
              setRowMenu(null);
              void pinSession(sid);
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)]"
          >
            <Pin className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
            <span>
              {sessionMeta[rowMenu.session.id]?.pinned
                ? translate(locale, "unpinSession")
                : translate(locale, "pinSession")}
            </span>
          </button>

          <button
            type="button"
            onClick={() => {
              const target = rowMenu.session;
              setRowMenu(null);
              void selectSession(target, { split: true });
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)]"
          >
            <SplitSquareHorizontal className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
            <span>{isZh ? "分屏对比" : "Compare split"}</span>
          </button>

          <button
            type="button"
            data-session-teleport-trigger="true"
            data-testid="row-menu-teleport-btn"
            onClick={(e) => {
              const target = rowMenu.session;
              const rect = e.currentTarget.getBoundingClientRect();
              openTeleportPanel(target, rect);
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)]"
          >
            <ArrowLeftRight className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
            <span>{isZh ? "接力 / Teleport" : "Teleport"}</span>
          </button>

          <div className="my-1 h-px bg-[var(--border-subtle)]" />

          <button
            type="button"
            onClick={() => {
              const target = rowMenu.session;
              const isArchived = Boolean(sessionMeta[target.id]?.archived);
              setRowMenu(null);
              if (isArchived) {
                void archiveSession(target.id, false);
              } else {
                void handleSessionExit("archive", target);
              }
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)]"
          >
            {sessionMeta[rowMenu.session.id]?.archived ? (
              <>
                <ArchiveRestore className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                <span>{translate(locale, "unarchiveSession")}</span>
              </>
            ) : (
              <>
                <Archive className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                <span>{translate(locale, "archiveSession")}</span>
              </>
            )}
          </button>

          {confirmDeleteSessionId === rowMenu.session.id ? (
            <div className="mt-1 flex items-center gap-1 px-1">
              <button
                type="button"
                data-testid="confirm-delete-session-btn"
                onClick={() => {
                  const target = rowMenu.session;
                  setConfirmDeleteSessionId(null);
                  setRowMenu(null);
                  void handleSessionExit("delete", target);
                }}
                className="flex-1 rounded-md bg-red-600 px-2 py-1 text-[11px] font-semibold text-white hover:bg-red-700"
              >
                {translate(locale, "confirmDeleteSession")}
              </button>
              <button
                type="button"
                onClick={() => setConfirmDeleteSessionId(null)}
                className="rounded-md border border-[var(--border-subtle)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              >
                {isZh ? "取消" : "Cancel"}
              </button>
            </div>
          ) : (
            <button
              type="button"
              data-testid="delete-session-btn"
              onClick={() => setConfirmDeleteSessionId(rowMenu.session.id)}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-red-500 hover:bg-red-500/10"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>{translate(locale, "deleteSession")}</span>
            </button>
          )}
          </div>,
          document.body
        )}

      {/* Fixed Session Teleport Control Popover */}
      {teleportMenu &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={teleportMenuRef}
            data-testid="session-teleport-panel"
            role="dialog"
            aria-label={isZh ? "跨端会话接力" : "Session Teleport"}
            style={{
              top: teleportMenu.top,
              left: teleportMenu.left,
              maxHeight: `calc(100vh - ${Math.max(8, teleportMenu.top + 8)}px)`,
              boxShadow: "var(--shadow-popover)"
            }}
            className="eq-modal-enter fixed z-50 w-[304px] overflow-y-auto rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-2.5 text-[12px] text-[var(--text-primary)]"
          >
            <div className="mb-2 flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5">
                <ArrowLeftRight className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
                <span className="truncate font-semibold">
                  {isZh ? "跨端接力 / Teleport" : "Session Teleport"}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  data-testid="teleport-refresh-btn"
                  disabled={teleportLoading}
                  onClick={() => void refreshTeleportStatus(teleportMenu.session)}
                  title={isZh ? "刷新锁状态" : "Refresh lock status"}
                  className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
                >
                  <RefreshCw className={`h-3 w-3 ${teleportLoading ? "animate-spin" : ""}`} />
                </button>
                <button
                  type="button"
                  onClick={() => setTeleportMenu(null)}
                  aria-label={isZh ? "关闭接力面板" : "Close teleport panel"}
                  className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>

            <div className="mb-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 px-2.5 py-2">
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="flex items-center gap-1.5 font-medium">
                  {teleportStatus?.locked ? (
                    <>
                      <Lock className="h-3 w-3 text-[var(--status-warn)]" />
                      <span>
                        {isZh ? "持有端：" : "Holder: "}
                        {formatTeleportHolderLabel(teleportStatus.holder)}
                      </span>
                    </>
                  ) : teleportStatus?.stale ? (
                    <>
                      <Unlock className="h-3 w-3 text-[var(--status-warn)]" />
                      <span className="text-[var(--status-warn)]">
                        {isZh ? "旧锁已过期（可接管）" : "Stale lock (recoverable)"}
                      </span>
                    </>
                  ) : (
                    <>
                      <Unlock className="h-3 w-3 text-[var(--status-ok)]" />
                      <span className="text-[var(--text-secondary)]">
                        {isZh ? "未锁定（可安全接力）" : "Unlocked"}
                      </span>
                    </>
                  )}
                </span>
                <span
                  data-testid="teleport-seq-badge"
                  className="tabular-nums rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]"
                >
                  seq #{teleportStatus?.seq ?? 0}
                </span>
              </div>
              <div className="mt-1 truncate font-mono text-[10px] text-[var(--text-muted)]">
                {teleportMenu.session.id}
              </div>
            </div>

            <div className="space-y-1">
              <button
                type="button"
                data-testid="teleport-to-cli-btn"
                disabled={teleportBusyTarget !== null}
                onClick={() => void handleTeleportTarget("cli")}
                className="flex w-full items-center justify-between rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/40 px-2.5 py-1.5 text-left transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
              >
                <span className="flex items-center gap-2">
                  <NerdTerminalIcon className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                  <span>{isZh ? "在 CLI 打开" : "Open in CLI"}</span>
                </span>
                <span className="font-mono text-[10px] text-[var(--text-muted)]">
                  equaxis teleport
                </span>
              </button>

              <button
                type="button"
                data-testid="teleport-to-companion-btn"
                disabled={teleportBusyTarget !== null}
                onClick={() => void handleTeleportTarget("companion")}
                className="flex w-full items-center justify-between rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/40 px-2.5 py-1.5 text-left transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
              >
                <span className="flex items-center gap-2">
                  <Bot className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                  <span>{isZh ? "发往 Companion Worker" : "Send to Companion Worker"}</span>
                </span>
                <span className="font-mono text-[10px] text-[var(--text-muted)]">worker</span>
              </button>

              <button
                type="button"
                data-testid="teleport-to-pwa-btn"
                disabled={teleportBusyTarget !== null}
                onClick={() => void handleTeleportTarget("pwa")}
                className="flex w-full items-center justify-between rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/40 px-2.5 py-1.5 text-left transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
              >
                <span className="flex items-center gap-2">
                  <Smartphone className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                  <span>{isZh ? "手机 PWA 接管" : "Hand off to Mobile PWA"}</span>
                </span>
                <span className="font-mono text-[10px] text-[var(--text-muted)]">pwa</span>
              </button>

              {teleportStatus?.locked && teleportStatus.holder !== "desktop" && (
                <button
                  type="button"
                  data-testid="teleport-to-desktop-btn"
                  disabled={teleportBusyTarget !== null}
                  onClick={() => void handleTeleportTarget("desktop")}
                  className="flex w-full items-center justify-between rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/40 px-2.5 py-1.5 text-left transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                >
                  <span className="flex items-center gap-2">
                    <Monitor className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                    <span>{isZh ? "接回 Desktop" : "Reclaim in Desktop"}</span>
                  </span>
                  <span className="font-mono text-[10px] text-[var(--text-muted)]">desktop</span>
                </button>
              )}
            </div>

            {teleportCommand && (
              <div className="mt-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2">
                <div className="mb-1 flex items-center justify-between gap-2 text-[10.5px] text-[var(--text-muted)]">
                  <span>{isZh ? "接力命令（不含凭据）" : "Teleport CLI command"}</span>
                  <button
                    type="button"
                    data-testid="teleport-copy-cmd-btn"
                    onClick={() => void copyCommandText(teleportCommand)}
                    className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    {teleportCopied ? (
                      <>
                        <Check className="h-3 w-3 text-[var(--status-ok)]" />
                        <span>{isZh ? "已复制" : "Copied"}</span>
                      </>
                    ) : (
                      <>
                        <Copy className="h-3 w-3" />
                        <span>{isZh ? "复制" : "Copy"}</span>
                      </>
                    )}
                  </button>
                </div>
                <div
                  data-testid="teleport-command-text"
                  className="break-all select-all font-mono text-[10.5px] leading-relaxed text-[var(--text-primary)]"
                >
                  {teleportCommand}
                </div>
              </div>
            )}

            {teleportNotice && (
              <div
                data-testid="teleport-notice"
                className={`mt-2 rounded-md px-2 py-1.5 text-[11px] ${
                  teleportNotice.kind === "error"
                    ? "bg-red-500/10 text-red-400"
                    : "bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                }`}
              >
                {teleportNotice.text}
              </div>
            )}

            <div className="mt-2 flex items-center justify-between border-t border-[var(--border-subtle)] pt-2">
              <span className="text-[10.5px] text-[var(--text-muted)]">
                {isZh ? "seq 乐观锁防跨端双写" : "Monotonic seq anti-dual-write"}
              </span>
              <button
                type="button"
                data-testid="teleport-release-btn"
                disabled={
                  teleportBusyTarget !== null ||
                  (!teleportStatus?.locked && !teleportStatus?.stale)
                }
                onClick={() => void handleTeleportRelease()}
                className="flex items-center gap-1 rounded-md border border-[var(--border-subtle)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-45"
              >
                <Unlock className="h-3 w-3" />
                <span>{isZh ? "释放锁" : "Release lock"}</span>
              </button>
            </div>
          </div>,
          document.body
        )}

      {/* Bottom Bar: Settings trigger */}
      <div className="border-t border-[var(--border-subtle)] p-2">
        <button
          type="button"
          onClick={() => setSettingsOpen(true)}
          className="flex h-8 w-full items-center gap-2 rounded-md px-2.5 text-[12.5px] text-[var(--text-secondary)] transition-all hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] active:scale-[0.985]"
        >
          <Settings className="h-3.5 w-3.5 text-[var(--text-muted)]" />
          <span>{translate(locale, "settingsLabel")}</span>
        </button>
      </div>

      <WorktreeExitModal
        open={Boolean(worktreeExitPrompt)}
        action={worktreeExitPrompt?.action ?? "archive"}
        session={worktreeExitPrompt?.session ?? null}
        worktree={worktreeExitPrompt?.worktree ?? null}
        mainBranch={
          worktreeExitPrompt ? resolveMainBranch(worktreeExitPrompt.worktrees) : "main"
        }
        onRemoveWorktree={
          worktreeExitPrompt
            ? (wt, force) =>
                removeSessionWorktree(
                  worktreeExitPrompt.session.cwd,
                  wt,
                  worktreeExitPrompt.worktrees,
                  force
                )
            : undefined
        }
        onClose={() => setWorktreeExitPrompt(null)}
      />

      <ProjectCreateModal
        open={projectModalOpen}
        initialMode="create"
        switchOnSuccess
        onClose={() => setProjectModalOpen(false)}
      />
    </aside>
  );
};
