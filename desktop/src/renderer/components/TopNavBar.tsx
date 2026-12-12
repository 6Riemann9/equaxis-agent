import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Clock,
  ExternalLink,
  FolderPlus,
  GitMerge,
  Loader2,
  MessageSquare,
  Pin,
  RefreshCw,
  Search,
  Settings,
  ShieldCheck,
  Sparkles,
  X,
  XCircle
} from "lucide-react";
import type {
  PrAutoMergeResult,
  PrAutofixResult,
  PrCheckItem,
  PrStatusSnapshot
} from "@shared/protocol";
import { formatShortcutForDisplay } from "@shared/shortcuts";
import { getDesktopClient } from "../lib/client";
import { useT } from "../lib/i18n";
import { useDesktopStore } from "../store/useDesktopStore";
import { BrandAppMenu } from "./BrandAppMenu";
import { AppReloadButton } from "./AppReloadButton";
import { NetworkProfileBadge } from "./NetworkProfileBadge";
import { NerdChevronIcon, NerdFolderIcon, NerdGitPrIcon } from "./NerdIcons";
import { ProjectCreateModal } from "./ProjectCreateModal";

/** 规范化工作区路径以便跨平台比对（处理斜杠方向、末尾分隔符与 Windows 盘符大小写） */
function normalizeProjectPathKey(rawPath: string): string {
  const normalized = rawPath.trim().replace(/\\/g, "/");
  if (!normalized) return "";
  const trimmed =
    normalized === "/" || /^[A-Za-z]:\/$/.test(normalized)
      ? normalized
      : normalized.replace(/\/+$/, "");
  if (/^[A-Za-z]:/.test(trimmed) || rawPath.includes("\\")) {
    return trimmed.toLowerCase();
  }
  return trimmed;
}

/** 判断两个工作区路径是否指向同一项目目录 */
function isSameProjectPath(a: string, b: string): boolean {
  const ka = normalizeProjectPathKey(a);
  const kb = normalizeProjectPathKey(b);
  return Boolean(ka && kb && ka === kb);
}

/** 从完整工作区路径提取末端目录名作为项目回退展示名称 */
function extractProjectBasename(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return "";
  const parts = trimmed.split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] ?? trimmed;
}

function renderCheckStatusIcon(status: PrCheckItem["status"], className = "h-3.5 w-3.5") {
  switch (status) {
    case "pass":
      return <CheckCircle2 className={`${className} shrink-0 text-[var(--status-ok)]`} />;
    case "fail":
      return <XCircle className={`${className} shrink-0 text-[var(--status-danger)]`} />;
    case "pending":
      return <Clock className={`${className} shrink-0 text-[var(--status-warn)]`} />;
    default:
      return <Clock className={`${className} shrink-0 text-[var(--text-muted)]`} />;
  }
}

function ciToneClass(ciStatus: PrStatusSnapshot["ciStatus"]): string {
  switch (ciStatus) {
    case "pass":
      return "text-[var(--status-ok)]";
    case "fail":
      return "text-[var(--status-danger)]";
    case "pending":
      return "text-[var(--status-warn)]";
    default:
      return "text-[var(--text-muted)]";
  }
}

function ciDotClass(ciStatus: PrStatusSnapshot["ciStatus"]): string {
  switch (ciStatus) {
    case "pass":
      return "bg-[var(--status-ok)]";
    case "fail":
      return "bg-[var(--status-danger)]";
    case "pending":
      return "bg-[var(--status-warn)] animate-pulse";
    default:
      return "bg-[var(--text-muted)]";
  }
}

export const TopNavBar: React.FC = () => {
  const locale = useDesktopStore((s) => s.locale);
  const shortcuts = useDesktopStore((s) => s.settings.shortcuts);
  const sidebarOpen = useDesktopStore((s) => s.sidebarOpen);
  const navHistory = useDesktopStore((s) => s.navHistory);
  const navHistoryIndex = useDesktopStore((s) => s.navHistoryIndex);
  const permissionNotice = useDesktopStore((s) => s.permissionNotice);
  const cwd = useDesktopStore((s) => s.cwd);
  const registeredProjects = useDesktopStore((s) => s.registeredProjects);
  const gitBranch = useDesktopStore((s) => s.gitStatus?.branch ?? "");
  const harnessSnapshot = useDesktopStore((s) => s.harnessSnapshot);

  const setSidebarOpen = useDesktopStore((s) => s.setSidebarOpen);
  const navigateBack = useDesktopStore((s) => s.navigateBack);
  const navigateForward = useDesktopStore((s) => s.navigateForward);
  const switchWorkspace = useDesktopStore((s) => s.switchWorkspace);
  const openSettingsAt = useDesktopStore((s) => s.openSettingsAt);
  const setCommandPaletteOpen = useDesktopStore((s) => s.setCommandPaletteOpen);
  const setSettingsOpen = useDesktopStore((s) => s.setSettingsOpen);
  const clearPermissionNotice = useDesktopStore((s) => s.clearPermissionNotice);
  const setComposerDraft = useDesktopStore((s) => s.setComposerDraft);
  const setSidebarView = useDesktopStore((s) => s.setSidebarView);

  const api = getDesktopClient();
  const isMacElectron = api.isElectron && api.platform === "darwin";
  const isWinElectron = api.isElectron && api.platform === "win32";
  const t = useT(locale);

  const canGoBack = navHistoryIndex > 0;
  const canGoForward = navHistoryIndex < navHistory.length - 1;

  // 顶栏当前项目快切浮层与新建/打开项目弹窗受控状态
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const [projectModalOpen, setProjectModalOpen] = useState(false);
  const projectSwitcherRef = useRef<HTMLDivElement>(null);

  const [prStatus, setPrStatus] = useState<PrStatusSnapshot | null>(null);
  const [prLoading, setPrLoading] = useState(false);
  const [panelOpen, setPanelOpen] = useState(false);
  const [autofixLoading, setAutofixLoading] = useState(false);
  const [autofixResult, setAutofixResult] = useState<PrAutofixResult | null>(null);
  const [draftInserted, setDraftInserted] = useState(false);
  // 受控 Auto-Merge 开关默认严格关闭
  const [autoMergeEnabled, setAutoMergeEnabled] = useState(false);
  const [autoMergeLoading, setAutoMergeLoading] = useState(false);
  const [autoMergeResult, setAutoMergeResult] = useState<PrAutoMergeResult | null>(null);

  const prContainerRef = useRef<HTMLDivElement>(null);
  const prEpochRef = useRef(0);

  const refreshPrStatus = useCallback(
    async (targetCwd: string) => {
      if (!targetCwd || typeof api.prStatus !== "function") {
        setPrStatus(null);
        return;
      }
      const epoch = ++prEpochRef.current;
      setPrLoading(true);
      try {
        const snapshot = await api.prStatus({ cwd: targetCwd });
        if (prEpochRef.current !== epoch) return;
        if (snapshot && snapshot.hasPr && snapshot.number !== null) {
          setPrStatus(snapshot);
        } else {
          setPrStatus(null);
          setPanelOpen(false);
        }
      } catch {
        if (prEpochRef.current !== epoch) return;
        // 未关联 PR 或缺失 gh 时静默隐藏
        setPrStatus(null);
        setPanelOpen(false);
      } finally {
        if (prEpochRef.current === epoch) {
          setPrLoading(false);
        }
      }
    },
    [api]
  );

  // 工作区或分支变更时刷新 PR 状态，并重置受控 Auto-Merge 开关为关闭
  useEffect(() => {
    prEpochRef.current += 1;
    setAutofixLoading(false);
    setAutoMergeLoading(false);
    setAutofixResult(null);
    setDraftInserted(false);
    setAutoMergeEnabled(false);
    setAutoMergeResult(null);
    if (!cwd) {
      setPrStatus(null);
      setPanelOpen(false);
      return;
    }
    void refreshPrStatus(cwd);
  }, [cwd, gitBranch, refreshPrStatus]);

  // 切换 PR 编号时确保受控开关保持默认关闭
  useEffect(() => {
    setAutoMergeEnabled(false);
    setAutoMergeResult(null);
  }, [prStatus?.number]);

  // 点击面板外部或按 Esc 收起项目快切菜单
  useEffect(() => {
    if (!projectMenuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (
        target &&
        projectSwitcherRef.current &&
        !projectSwitcherRef.current.contains(target)
      ) {
        setProjectMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setProjectMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [projectMenuOpen]);

  // 计算有效已注册项目列表（置顶优先 + 最近打开排序）与当前项目名称
  const availableProjects = useMemo(() => {
    return registeredProjects
      .filter((p) => p.exists)
      .sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        if (b.lastOpenedAt !== a.lastOpenedAt) return b.lastOpenedAt - a.lastOpenedAt;
        return a.name.localeCompare(b.name);
      });
  }, [registeredProjects]);

  const currentProjectLabel = useMemo(() => {
    if (cwd) {
      const matched = registeredProjects.find((p) => isSameProjectPath(p.path, cwd));
      if (matched?.name?.trim()) return matched.name.trim();
      const base = extractProjectBasename(cwd);
      if (base) return base;
    }
    return t("vm.topNav.selectProject");
  }, [cwd, registeredProjects, t]);

  // 点击面板外部或按 Esc 收起 PR 面板
  useEffect(() => {
    if (!panelOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (target && prContainerRef.current && !prContainerRef.current.contains(target)) {
        setPanelOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setPanelOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [panelOpen]);

  const equaxisGatePassed = Boolean(harnessSnapshot?.ok && harnessSnapshot?.doctor?.ok);
  const showPrBadge = Boolean(prStatus && prStatus.hasPr && prStatus.number !== null);

  const handleTriggerAutofix = async () => {
    const targetCwd = cwd;
    const epoch = prEpochRef.current;
    if (!targetCwd || !prStatus?.number || autofixLoading || typeof api.prAutofix !== "function") {
      return;
    }
    setAutofixLoading(true);
    setDraftInserted(false);
    try {
      const result = await api.prAutofix({
        cwd: targetCwd,
        prNumber: prStatus.number,
        branch: prStatus.headRefName || undefined
      });
      if (prEpochRef.current !== epoch || useDesktopStore.getState().cwd !== targetCwd) return;
      setAutofixResult(result);
      if (result.ok && !result.blocked && result.prompt) {
        setComposerDraft(result.prompt);
        setDraftInserted(true);
      }
    } catch (err) {
      if (prEpochRef.current !== epoch || useDesktopStore.getState().cwd !== targetCwd) return;
      setAutofixResult({
        ok: false,
        blocked: true,
        blockReason: err instanceof Error ? err.message : String(err),
        prNumber: prStatus.number,
        branch: prStatus.headRefName || prStatus.branch,
        url: prStatus.url,
        isolatedWorktree: true,
        worktreeBranch: `autofix/pr-${prStatus.number}`,
        worktreePath: "",
        maxRounds: 3,
        currentRound: 1,
        costBrake: {
          enabled: true,
          maxCostUsd: 2.0,
          spentUsd: 0,
          remainingUsd: 2.0,
          triggered: false
        },
        failedChecks: [],
        unresolvedReviews: [],
        steps: [],
        summary: err instanceof Error ? err.message : String(err),
        prompt: "",
        generatedAt: new Date().toISOString()
      });
    } finally {
      if (prEpochRef.current === epoch && useDesktopStore.getState().cwd === targetCwd) {
        setAutofixLoading(false);
      }
    }
  };

  const handleToggleAutoMerge = () => {
    const next = !autoMergeEnabled;
    setAutoMergeEnabled(next);
    setAutoMergeResult(null);
  };

  const handleExecuteAutoMerge = async () => {
    const targetCwd = cwd;
    const epoch = prEpochRef.current;
    if (
      !targetCwd ||
      !prStatus?.number ||
      !autoMergeEnabled ||
      autoMergeLoading ||
      typeof api.prAutoMerge !== "function"
    ) {
      return;
    }
    setAutoMergeLoading(true);
    try {
      const result = await api.prAutoMerge({
        cwd: targetCwd,
        prNumber: prStatus.number,
        branch: prStatus.headRefName || undefined,
        userAutoMergeEnabled: autoMergeEnabled,
        equaxisGatePassed
      });
      if (prEpochRef.current !== epoch || useDesktopStore.getState().cwd !== targetCwd) return;
      setAutoMergeResult(result);
      if (result.merged) {
        setAutoMergeEnabled(false);
        await refreshPrStatus(targetCwd);
      }
    } catch (err) {
      if (prEpochRef.current !== epoch || useDesktopStore.getState().cwd !== targetCwd) return;
      setAutoMergeResult({
        ok: false,
        merged: false,
        allowed: false,
        prNumber: prStatus.number,
        mergeMethod: "squash",
        reasons: [err instanceof Error ? err.message : String(err)],
        gate: {
          ciGreen: prStatus.ciStatus === "pass",
          reviewApproved:
            prStatus.reviewDecision === "APPROVED" && prStatus.unresolvedCommentCount === 0,
          equaxisGatePassed,
          userAutoMergeEnabled: autoMergeEnabled,
          mergeable: prStatus.mergeable === "MERGEABLE",
          prOpenAndReady: prStatus.state === "OPEN" && !prStatus.isDraft
        },
        pr: prStatus
      });
    } finally {
      if (prEpochRef.current === epoch && useDesktopStore.getState().cwd === targetCwd) {
        setAutoMergeLoading(false);
      }
    }
  };

  return (
    <header
      className={`app-drag relative z-30 flex h-[38px] shrink-0 select-none items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-2.5 ${
        isMacElectron ? "pl-[78px]" : ""
      } ${isWinElectron ? "pr-[140px]" : ""}`}
    >
      {/* Left: Brand mark + Sidebar toggle + Back/Forward navigation + Project quick switcher */}
      <div className="app-no-drag flex min-w-0 items-center gap-1">
        <BrandAppMenu />

        <button
          type="button"
          data-testid="sidebar-toggle-btn"
          onClick={() => setSidebarOpen(!sidebarOpen)}
          title={t("toggleSidebar")}
          aria-label={t("toggleSidebar")}
          aria-pressed={sidebarOpen}
          className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-md transition-all duration-150 active:scale-[0.90] ${
            sidebarOpen
              ? "text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
              : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          }`}
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            className="h-4 w-4"
          >
            <rect width="18" height="18" x="3" y="3" rx="2" />
            <rect
              x="4"
              y="4"
              width="5"
              height="16"
              rx="1"
              fill="currentColor"
              stroke="none"
              className="transition-[transform,opacity] duration-[220ms] ease-[var(--ease-out-quint)]"
              style={{
                transformOrigin: "4px 12px",
                transform: sidebarOpen ? "scaleX(1)" : "scaleX(0)",
                opacity: sidebarOpen ? 0.22 : 0
              }}
            />
            <line
              x1="9"
              y1="3"
              x2="9"
              y2="21"
              data-testid="sidebar-icon-divider"
              className="transition-transform duration-[220ms] ease-[var(--ease-out-quint)]"
              style={{
                transform: sidebarOpen ? "translateX(0px)" : "translateX(-2.5px)"
              }}
            />
          </svg>
        </button>

        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            disabled={!canGoBack}
            onClick={navigateBack}
            title={t("navBack")}
            aria-label={t("navBack")}
            className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-secondary)] transition-all hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] active:scale-[0.96] disabled:pointer-events-none disabled:opacity-35"
          >
            <NerdChevronIcon direction="left" className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            disabled={!canGoForward}
            onClick={navigateForward}
            title={t("navForward")}
            aria-label={t("navForward")}
            className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-secondary)] transition-all hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] active:scale-[0.96] disabled:pointer-events-none disabled:opacity-35"
          >
            <NerdChevronIcon direction="right" className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* 当前项目快捷切换器 */}
        <div ref={projectSwitcherRef} className="app-no-drag relative ml-0.5 flex min-w-0 items-center">
          <button
            type="button"
            data-testid="topbar-project-switcher"
            aria-expanded={projectMenuOpen}
            aria-haspopup="menu"
            title={cwd || currentProjectLabel}
            aria-label={t("vm.topNav.switchProjectAria", { name: currentProjectLabel })}
            onClick={() => {
              setPanelOpen(false);
              setProjectMenuOpen((prev) => !prev);
            }}
            className={`app-no-drag flex h-7 max-w-[180px] min-w-0 items-center gap-1.5 rounded-md border px-2 text-[11.5px] transition-all active:scale-[0.97] ${
              projectMenuOpen
                ? "border-[var(--border-strong)] bg-[var(--bg-active)] text-[var(--text-primary)]"
                : "border-[var(--border-subtle)] bg-[var(--bg-surface)]/75 text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
          >
            <NerdFolderIcon open={projectMenuOpen} className="h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 truncate font-medium text-[var(--text-primary)]">
              {currentProjectLabel}
            </span>
            <NerdChevronIcon
              direction="down"
              className={`h-3 w-3 shrink-0 text-[var(--text-muted)] transition-transform ${
                projectMenuOpen ? "rotate-180" : ""
              }`}
            />
          </button>

          {projectMenuOpen && (
            <div
              data-testid="topbar-project-menu"
              role="menu"
              aria-label={t("vm.topNav.registeredProjectsAria")}
              className="app-no-drag eq-modal-enter absolute left-0 top-[34px] z-50 w-[308px] max-w-[calc(100vw-24px)] rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5 text-[12px] text-[var(--text-primary)]"
              style={{ boxShadow: "var(--shadow-popover)" }}
            >
              <div className="flex items-center justify-between px-2 py-1 text-[10.5px] font-medium text-[var(--text-muted)]">
                <span>{t("vm.topNav.registeredProjects")}</span>
                <span className="font-mono tabular-nums">{availableProjects.length}</span>
              </div>

              {availableProjects.length === 0 ? (
                <div className="px-2.5 py-3 text-center text-[11.5px] text-[var(--text-muted)]">
                  {t("vm.topNav.noRegisteredProjects")}
                </div>
              ) : (
                <div className="max-h-[260px] space-y-0.5 overflow-y-auto">
                  {availableProjects.map((project) => {
                    const isCurrent = Boolean(cwd && isSameProjectPath(project.path, cwd));
                    return (
                      <button
                        key={project.id}
                        type="button"
                        role="menuitem"
                        data-testid={`topbar-project-item-${project.id}`}
                        onClick={() => {
                          setProjectMenuOpen(false);
                          void switchWorkspace(project.path);
                        }}
                        className={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left transition-colors ${
                          isCurrent
                            ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                            : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            {project.pinned && (
                              <Pin
                                className="h-3 w-3 shrink-0 text-[var(--accent-primary)]"
                                aria-label={t("vm.topNav.pinnedAria")}
                              />
                            )}
                            <span
                              className={`truncate text-[12px] ${
                                isCurrent
                                  ? "font-semibold text-[var(--text-primary)]"
                                  : "font-medium text-[var(--text-primary)]"
                              }`}
                            >
                              {project.name}
                            </span>
                            {isCurrent && (
                              <span className="shrink-0 rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent-primary)]">
                                {t("vm.topNav.activeBadge")}
                              </span>
                            )}
                          </div>
                          <div
                            className="mt-0.5 truncate font-mono text-[10.5px] text-[var(--text-muted)]"
                            title={project.path}
                          >
                            {project.path}
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-1.5">
                          <span
                            className="rounded-full bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-[var(--text-secondary)]"
                            title={t("vm.topNav.sessionsCountTitle", { count: project.sessionCount })}
                          >
                            {project.sessionCount}
                          </span>
                          {isCurrent && (
                            <Check className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
                          )}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}

              <div className="my-1 border-t border-[var(--border-subtle)]" />

              <button
                type="button"
                role="menuitem"
                data-testid="topbar-new-or-open-project-btn"
                onClick={() => {
                  setProjectMenuOpen(false);
                  setProjectModalOpen(true);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
              >
                <FolderPlus className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
                <span>{t("vm.topNav.newOrOpenProject")}</span>
              </button>

              <button
                type="button"
                role="menuitem"
                data-testid="topbar-manage-projects-btn"
                onClick={() => {
                  setProjectMenuOpen(false);
                  openSettingsAt("projects");
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <Settings className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                <span>{t("vm.topNav.manageAllProjects")}</span>
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Right: Optional PR lifecycle badge + Restrained Search & Settings icons */}
      <div className="app-no-drag flex shrink-0 items-center gap-1">
        <NetworkProfileBadge />
        {showPrBadge && prStatus && (
          <div ref={prContainerRef} className="relative flex items-center">
            <button
              type="button"
              data-testid="pr-lifecycle-badge"
              aria-expanded={panelOpen}
              aria-label={t("vm.topNav.prPanelAria", { number: prStatus.number ?? 0 })}
              onClick={() => {
                setProjectMenuOpen(false);
                setPanelOpen((prev) => !prev);
              }}
              className={`flex h-7 items-center gap-1.5 whitespace-nowrap rounded-md border px-2 text-[11.5px] transition-all active:scale-[0.97] ${
                panelOpen
                  ? "border-[var(--border-strong)] bg-[var(--bg-active)] text-[var(--text-primary)]"
                  : "border-[var(--border-subtle)] bg-[var(--bg-surface)]/75 text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              }`}
            >
              <NerdGitPrIcon className={`h-3.5 w-3.5 ${ciToneClass(prStatus.ciStatus)}`} />
              <span className="font-mono font-medium tabular-nums text-[var(--text-primary)]">
                #{prStatus.number}
              </span>
              <span
                className="flex items-center gap-1 text-[10.5px]"
                title={t("vm.topNav.ciTitle", {
                  passed: prStatus.checksSummary.passed,
                  total: prStatus.checksSummary.total
                })}
              >
                <span className={`h-1.5 w-1.5 rounded-full ${ciDotClass(prStatus.ciStatus)}`} />
                {prStatus.checksSummary.total > 0 && (
                  <span className="font-mono tabular-nums text-[var(--text-secondary)]">
                    {prStatus.checksSummary.passed}/{prStatus.checksSummary.total}
                  </span>
                )}
              </span>
              <span
                className={`flex items-center gap-0.5 font-mono text-[10.5px] tabular-nums ${
                  prStatus.unresolvedCommentCount > 0
                    ? "text-[var(--status-warn)]"
                    : "text-[var(--text-muted)]"
                }`}
                title={t("vm.topNav.unresolvedCommentsTitle", {
                  count: prStatus.unresolvedCommentCount
                })}
              >
                <MessageSquare className="h-3 w-3" />
                {prStatus.unresolvedCommentCount}
              </span>
              <NerdChevronIcon
                direction="down"
                className={`h-3 w-3 text-[var(--text-muted)] transition-transform ${
                  panelOpen ? "rotate-180" : ""
                }`}
              />
            </button>

            {panelOpen && (
              <div
                data-testid="pr-lifecycle-panel"
                className="eq-modal-enter absolute right-0 top-[34px] z-50 max-h-[calc(100vh-80px)] w-[364px] max-w-[calc(100vw-24px)] overflow-y-auto rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-3 text-[12px] text-[var(--text-primary)]"
                style={{ boxShadow: "var(--shadow-popover)" }}
              >
                {/* PR Header */}
                <div className="flex items-start justify-between gap-2 border-b border-[var(--border-subtle)] pb-2.5">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="font-mono text-[11px] font-semibold text-[var(--accent-primary)]">
                        #{prStatus.number}
                      </span>
                      <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]">
                        {prStatus.isDraft ? "DRAFT" : prStatus.state}
                      </span>
                      <span className="truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                        {prStatus.headRefName || prStatus.branch} → {prStatus.baseRefName || "main"}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        if (prStatus.url && /^https?:\/\//i.test(prStatus.url)) {
                          void api.openExternal?.(prStatus.url);
                        }
                      }}
                      className="mt-1 flex w-full items-center gap-1 text-left text-[12.5px] font-medium text-[var(--text-primary)] hover:text-[var(--accent-primary)]"
                      title={prStatus.title || prStatus.url}
                    >
                      <span className="truncate">{prStatus.title || `PR #${prStatus.number}`}</span>
                      {prStatus.url && <ExternalLink className="h-3 w-3 shrink-0 opacity-70" />}
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={() => void refreshPrStatus(cwd)}
                    disabled={prLoading}
                    title={t("vm.topNav.refreshPr")}
                    aria-label={t("vm.topNav.refreshPr")}
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${prLoading ? "animate-spin" : ""}`} />
                  </button>
                </div>

                {/* 4-Gate Status Strip */}
                <div className="mt-2.5 grid grid-cols-2 gap-1.5 text-[11px]">
                  <div className="flex items-center justify-between rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-2 py-1">
                    <span className="text-[var(--text-muted)]">CI</span>
                    <span className={`font-medium ${ciToneClass(prStatus.ciStatus)}`}>
                      {prStatus.ciStatus === "pass"
                        ? t("vm.topNav.ciPassed")
                        : prStatus.ciStatus === "fail"
                          ? t("vm.topNav.ciFailed", { count: prStatus.checksSummary.failed })
                          : prStatus.ciStatus === "pending"
                            ? t("vm.topNav.ciPending")
                            : t("vm.topNav.ciNone")}
                    </span>
                  </div>
                  <div className="flex items-center justify-between rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-2 py-1">
                    <span className="text-[var(--text-muted)]">{t("vm.topNav.reviewLabel")}</span>
                    <span
                      className={`font-medium ${
                        prStatus.reviewDecision === "APPROVED" &&
                        prStatus.unresolvedCommentCount === 0
                          ? "text-[var(--status-ok)]"
                          : prStatus.reviewDecision === "CHANGES_REQUESTED" ||
                              prStatus.unresolvedCommentCount > 0
                            ? "text-[var(--status-warn)]"
                            : "text-[var(--text-secondary)]"
                      }`}
                    >
                      {prStatus.reviewDecision}
                    </span>
                  </div>
                  <div className="flex items-center justify-between rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-2 py-1">
                    <span className="text-[var(--text-muted)]">{t("vm.topNav.mergeLabel")}</span>
                    <span
                      className={`font-medium ${
                        prStatus.mergeable === "MERGEABLE"
                          ? "text-[var(--status-ok)]"
                          : prStatus.mergeable === "CONFLICTING"
                            ? "text-[var(--status-danger)]"
                            : "text-[var(--text-muted)]"
                      }`}
                    >
                      {prStatus.mergeable}
                    </span>
                  </div>
                  <div className="flex items-center justify-between rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-2 py-1">
                    <span className="text-[var(--text-muted)]">Equaxis</span>
                    <span
                      className={`font-medium ${
                        equaxisGatePassed
                          ? "text-[var(--status-ok)]"
                          : "text-[var(--status-warn)]"
                      }`}
                    >
                      {equaxisGatePassed
                        ? t("vm.topNav.gateOk")
                        : t("vm.topNav.gateNotReady")}
                    </span>
                  </div>
                </div>

                {/* Checks List */}
                <div className="mt-2.5">
                  <div className="mb-1 flex items-center justify-between text-[11px] text-[var(--text-muted)]">
                    <span>
                      {t("vm.topNav.checksCount", {
                        passed: prStatus.checksSummary.passed,
                        total: prStatus.checksSummary.total
                      })}
                    </span>
                    <span>
                      {t("vm.topNav.unresolvedCount", { count: prStatus.unresolvedCommentCount })}
                    </span>
                  </div>
                  {prStatus.checks.length > 0 ? (
                    <div className="max-h-[120px] space-y-1 overflow-y-auto rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 p-1.5">
                      {prStatus.checks.map((item, idx) => (
                        <div
                          key={`${item.name}-${idx}`}
                          className="flex items-center justify-between gap-2 rounded px-1.5 py-0.5 text-[11px] hover:bg-[var(--bg-hover)]"
                        >
                          <div className="flex min-w-0 items-center gap-1.5">
                            {renderCheckStatusIcon(item.status, "h-3 w-3")}
                            <span className="truncate text-[var(--text-primary)]">{item.name}</span>
                          </div>
                          <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                            {item.conclusion || item.status}
                          </span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 px-2.5 py-2 text-[11px] text-[var(--text-muted)]">
                      {t("vm.topNav.noCiChecks")}
                    </div>
                  )}
                </div>

                {/* /autofix-pr 诊断修复 */}
                <div className="mt-2.5 border-t border-[var(--border-subtle)] pt-2.5">
                  <button
                    type="button"
                    data-testid="pr-autofix-btn"
                    onClick={() => void handleTriggerAutofix()}
                    disabled={autofixLoading}
                    className="flex w-full items-center justify-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--text-primary)] transition-all hover:bg-[var(--bg-active)] active:scale-[0.98] disabled:opacity-60"
                  >
                    {autofixLoading ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Sparkles className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                    )}
                    <span>
                      {t("vm.topNav.runAutofix")}
                    </span>
                  </button>

                  {autofixResult && (
                    <div
                      data-testid="pr-autofix-summary"
                      className={`mt-2 rounded-md border p-2 text-[11px] ${
                        autofixResult.blocked
                          ? "border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)]"
                          : "border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70"
                      }`}
                    >
                      <div className="font-medium text-[var(--text-primary)]">
                        {autofixResult.summary}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                        <span>Worktree: {autofixResult.worktreeBranch}</span>
                        <span>
                          Rounds: {autofixResult.currentRound}/{autofixResult.maxRounds}
                        </span>
                        <span>
                          Budget: ${autofixResult.costBrake.spentUsd.toFixed(2)}/
                          ${autofixResult.costBrake.maxCostUsd.toFixed(2)}
                        </span>
                      </div>
                      {autofixResult.steps.length > 0 && (
                        <ul className="mt-1.5 space-y-0.5 text-[10.5px] text-[var(--text-secondary)]">
                          {autofixResult.steps.slice(0, 3).map((step, i) => (
                            <li key={step.id} className="truncate">
                              {i + 1}. {step.title}
                            </li>
                          ))}
                        </ul>
                      )}
                      {autofixResult.prompt && !autofixResult.blocked && (
                        <div className="mt-1.5 flex items-center justify-between gap-2">
                          <span className="text-[10.5px] text-[var(--status-ok)]">
                            {draftInserted
                              ? t("vm.topNav.insertedComposer")
                              : t("vm.topNav.planReady")}
                          </span>
                          <button
                            type="button"
                            onClick={() => {
                              setComposerDraft(autofixResult.prompt);
                              setDraftInserted(true);
                              setSidebarView("sessions");
                              setPanelOpen(false);
                            }}
                            className="rounded border border-[var(--border-strong)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                          >
                            {t("vm.topNav.openInComposer")}
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {/* 受控 Auto-Merge 门禁（默认关闭） */}
                <div className="mt-2.5 border-t border-[var(--border-subtle)] pt-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      <ShieldCheck className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                      <span className="text-[11.5px] font-medium">
                        {t("vm.topNav.autoMergeTitle")}
                      </span>
                      <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                        {autoMergeEnabled
                          ? t("vm.topNav.autoMergeEnabled")
                          : t("vm.topNav.autoMergeOff")}
                      </span>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      data-testid="pr-automerge-switch"
                      aria-checked={autoMergeEnabled}
                      aria-label={t("vm.topNav.autoMergeSwitchAria")}
                      onClick={handleToggleAutoMerge}
                      className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors ${
                        autoMergeEnabled
                          ? "border-[var(--status-ok)] bg-[var(--status-ok)]/85"
                          : "border-[var(--border-strong)] bg-[var(--bg-elevated)]"
                      }`}
                    >
                      <span
                        className={`inline-block h-3.5 w-3.5 transform rounded-full shadow-sm transition-transform ${
                          autoMergeEnabled
                            ? "translate-x-4 bg-white"
                            : "translate-x-0.5 bg-[var(--text-primary)]"
                        }`}
                      />
                    </button>
                  </div>

                  {autoMergeEnabled && (
                    <div className="mt-2 space-y-1.5">
                      <div className="grid grid-cols-2 gap-1 text-[10.5px] text-[var(--text-secondary)]">
                        <span>
                          {prStatus.ciStatus === "pass" ? "✓" : "✕"} {t("vm.topNav.ciGreen")}
                        </span>
                        <span>
                          {prStatus.reviewDecision === "APPROVED" &&
                          prStatus.unresolvedCommentCount === 0
                            ? "✓"
                            : "✕"}{" "}
                          {t("vm.topNav.approvedClean")}
                        </span>
                        <span>
                          {equaxisGatePassed ? "✓" : "✕"}{" "}
                          {t("vm.topNav.equaxisGate")}
                        </span>
                        <span>
                          {prStatus.mergeable === "MERGEABLE" ? "✓" : "✕"}{" "}
                          {t("vm.topNav.mergeable")}
                        </span>
                      </div>

                      <button
                        type="button"
                        data-testid="pr-automerge-exec-btn"
                        onClick={() => void handleExecuteAutoMerge()}
                        disabled={autoMergeLoading}
                        className="flex w-full items-center justify-center gap-1.5 rounded-md bg-[var(--accent-primary)] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--accent-ink)] transition-opacity hover:opacity-90 disabled:opacity-60"
                      >
                        {autoMergeLoading ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <GitMerge className="h-3.5 w-3.5" />
                        )}
                        <span>
                          {t("vm.topNav.verifyAutoMerge")}
                        </span>
                      </button>
                    </div>
                  )}

                  {autoMergeResult && (
                    <div
                      data-testid="pr-automerge-result"
                      className={`mt-2 rounded-md border p-2 text-[11px] ${
                        autoMergeResult.merged
                          ? "border-[var(--status-ok)]/40 bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                          : "border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] text-[var(--status-danger)]"
                      }`}
                    >
                      {autoMergeResult.merged ? (
                        <div>
                          {t("vm.topNav.mergedPr", { number: autoMergeResult.prNumber ?? "" })}
                        </div>
                      ) : (
                        <div className="space-y-0.5">
                          <div className="font-medium">
                            {t("vm.topNav.autoMergeBlocked")}
                          </div>
                          {autoMergeResult.reasons.map((reason, idx) => (
                            <div key={idx} className="text-[10.5px]">
                              • {reason}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        <AppReloadButton />

        <button
          type="button"
          onClick={() => setCommandPaletteOpen(true)}
          title={
            formatShortcutForDisplay(shortcuts.commandPalette)
              ? `${t("searchFilesCommands")} (${formatShortcutForDisplay(shortcuts.commandPalette)})`
              : t("searchFilesCommands")
          }
          aria-label={t("searchFilesCommands")}
          className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-secondary)] transition-all hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] active:scale-[0.96]"
        >
          <Search className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          onClick={() => setSettingsOpen(true)}
          title={
            formatShortcutForDisplay(shortcuts.openSettings)
              ? `${t("openSettings")} (${formatShortcutForDisplay(shortcuts.openSettings)})`
              : t("openSettings")
          }
          aria-label={t("openSettings")}
          className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-secondary)] transition-all hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] active:scale-[0.96]"
        >
          <Settings className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Floating policy / runtime notice toast */}
      {permissionNotice && (
        <div
          className="app-no-drag eq-modal-enter absolute right-4 top-10 z-50 flex max-w-md items-center gap-2 rounded-xl border border-[var(--status-danger)]/40 bg-[var(--bg-surface)] px-3 py-2 text-[12px] text-[var(--status-danger)]"
          style={{ boxShadow: "var(--shadow-popover)" }}
        >
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span className="flex-1">{permissionNotice}</span>
          <button
            type="button"
            aria-label={t("vm.topNav.dismissNotice")}
            onClick={clearPermissionNotice}
            className="rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* 受控新建或打开项目弹窗 */}
      <ProjectCreateModal
        open={projectModalOpen}
        initialMode="open"
        switchOnSuccess
        onClose={() => setProjectModalOpen(false)}
      />
    </header>
  );
};
