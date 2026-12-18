import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  MessageSquare,
  Search,
  Settings,
  X
} from "lucide-react";
import type {
  PrAutoMergeResult,
  PrAutofixResult,
  PrStatusSnapshot
} from "@shared/protocol";
import { formatShortcutForDisplay } from "@shared/shortcuts";
import { getDesktopClient } from "../lib/client";
import { useT } from "../lib/i18n";
import { createSidebarWorkspaceFilter } from "../lib/sidebar-projects";
import { useDesktopStore } from "../store/useDesktopStore";
import { BrandAppMenu } from "./BrandAppMenu";
import { AppReloadButton } from "./AppReloadButton";
import { ExternalIdeOpenButton } from "./ui/ExternalIdeOpenButton";
import { NetworkProfileBadge } from "./NetworkProfileBadge";
import { SandboxTrustBadge } from "./SandboxTrustBadge";
import { NerdChevronIcon, NerdPlainFolderIcon, NerdGitPrIcon } from "./NerdChromeIcons";
import { ProjectCreateModal } from "./LazyProjectCreateModal";
const TopNavNodeSwitcher = React.lazy(() =>
  import("./pa/lazy-chrome").then((m) => ({ default: m.TopNavNodeSwitcher }))
);

const PullRequestPanel = React.lazy(() => import("./PullRequestPanel"));
const TopNavProjectMenu = React.lazy(() =>
  import("./sidebar/SessionRowMenus").then((m) => ({ default: m.TopNavProjectMenu }))
);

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
  const worktrees = useDesktopStore((s) => s.worktrees);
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
  const projectModalOpen = useDesktopStore((s) => s.projectModalOpen);
  const setProjectModalOpen = useDesktopStore((s) => s.setProjectModalOpen);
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

  const projectCwd = useMemo(
    () => createSidebarWorkspaceFilter(registeredProjects, worktrees)(cwd) ? cwd : "",
    [cwd, registeredProjects, worktrees]
  );
  const currentProjectLabel = useMemo(() => {
    if (projectCwd) {
      const matched = registeredProjects.find(
        (p) =>
          isSameProjectPath(p.path, projectCwd) ||
          Boolean(p.canonicalPath && isSameProjectPath(p.canonicalPath, projectCwd))
      );
      if (matched?.name?.trim()) return matched.name.trim();
      const base = extractProjectBasename(projectCwd);
      if (base) return base;
    }
    return t("vm.topNav.selectProject");
  }, [projectCwd, registeredProjects, t]);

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

        {/* PA 多机节点切换器 */}
        <React.Suspense fallback={null}>
          <TopNavNodeSwitcher />
        </React.Suspense>

        {/* 当前项目快捷切换器 */}
        <div ref={projectSwitcherRef} className="app-no-drag relative ml-0.5 flex min-w-0 items-center">
          <button
            type="button"
            data-testid="topbar-project-switcher"
            aria-expanded={projectMenuOpen}
            aria-haspopup="menu"
            title={projectCwd || currentProjectLabel}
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
            <NerdPlainFolderIcon open={projectMenuOpen} className="h-3.5 w-3.5 shrink-0" />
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
            <React.Suspense fallback={null}>
              <TopNavProjectMenu
                availableProjects={availableProjects}
                cwd={cwd}
                isSameProjectPath={isSameProjectPath}
                t={t}
                onSelectProject={(path) => {
                  setProjectMenuOpen(false);
                  void switchWorkspace(path);
                }}
                onNewOrOpenProject={() => {
                  setProjectMenuOpen(false);
                  setProjectModalOpen(true);
                }}
                onManageProjects={() => {
                  setProjectMenuOpen(false);
                  openSettingsAt("projects");
                }}
              />
            </React.Suspense>
          )}
        </div>
      </div>

      {/* Right: Optional PR lifecycle badge + Restrained Search & Settings icons */}
      <div className="app-no-drag flex shrink-0 items-center gap-1">
        <SandboxTrustBadge />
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
                <React.Suspense fallback={<span role="status">{t("common.loading")}</span>}>
                  <PullRequestPanel
                    t={t}
                    prStatus={prStatus}
                    prLoading={prLoading}
                    ciTone={ciToneClass(prStatus.ciStatus)}
                    equaxisGatePassed={equaxisGatePassed}
                    autofixLoading={autofixLoading}
                    autofixResult={autofixResult}
                    draftInserted={draftInserted}
                    autoMergeEnabled={autoMergeEnabled}
                    autoMergeLoading={autoMergeLoading}
                    autoMergeResult={autoMergeResult}
                    onRefresh={() => void refreshPrStatus(cwd)}
                    onTriggerAutofix={() => void handleTriggerAutofix()}
                    onInsertDraft={(prompt) => {
                      setComposerDraft(prompt);
                      setDraftInserted(true);
                      setSidebarView("sessions");
                      setPanelOpen(false);
                    }}
                    onToggleAutoMerge={handleToggleAutoMerge}
                    onExecuteAutoMerge={() => void handleExecuteAutoMerge()}
                  />
                </React.Suspense>
              </div>
            )}
          </div>
        )}

        {cwd && (
          <ExternalIdeOpenButton
            locale={locale}
            targetPath={cwd}
            size="md"
            testId="topnav-open-external-btn"
          />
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
      {projectModalOpen && (
        <React.Suspense fallback={null}>
          <ProjectCreateModal open initialMode="open" switchOnSuccess onClose={() => setProjectModalOpen(false)} />
        </React.Suspense>
      )}
    </header>
  );
};
