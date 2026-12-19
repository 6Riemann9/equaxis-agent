import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { GripVertical, LayoutGrid, X } from "lucide-react";
import type { WorkspacePaneId } from "@shared/protocol";
import { resolveSessionDisplayTitle } from "@shared/session-naming";
import { isAskUserApprovalItem } from "../lib/approval-display";
import { useT } from "../lib/i18n";
import { extractSessionPaneId, getPaneDockSide, makeSessionPaneId } from "../lib/split-layout";
import { useFocusTrap } from "../lib/useFocusTrap";
import { useDesktopStore, type SecondaryPaneId } from "../store/useDesktopStore";
import { summarizeTrackedDiff } from "./changes/ChangesDiffHelpers";
import { ChatThreadPaneSlot } from "./chat/ChatThreadEmptyPane";
import { EqIcon } from "./EquaxisIcons";
import { WorkspacePaneIcon } from "./icons/WorkspacePaneIcon";
import { PaneErrorBoundary } from "./ui/PaneErrorBoundary";
import { PaneHeaderSlotContext } from "./workspace/PaneHeaderSlotContext";
import { useWorkspaceDragAndResize } from "./workspace/useWorkspaceDragAndResize";
import {
  computeDockDialogPosition,
  getPaneMeta,
  resolveValidMaximizedPane,
  summarizeWorkspaceSwarm
} from "./workspace/workspace-pane-helpers";
import { WorkspaceDockMenuContent } from "./workspace/WorkspaceDockMenuContent";
import { WorkspaceDragOverlays } from "./workspace/WorkspaceDragOverlays";
import { WorkspaceHeaderBar } from "./workspace/WorkspaceHeaderBar";
import { WorkspaceSplitChatCompare } from "./workspace/WorkspaceSplitChatCompare";
import { WorkspaceSplitNode } from "./workspace/WorkspaceSplitNode";
import { WorkspaceStackedTabsBar } from "./workspace/WorkspaceStackedTabsBar";

// 重型工作区子面板按需懒加载，避免在仅开启对话主面板时提前加载终端、预览与编辑器依赖
const AppPreviewPane = React.lazy(() =>
  import("./AppPreviewPane").then((m) => ({ default: m.AppPreviewPane }))
);
const ChangesPane = React.lazy(() =>
  import("./ChangesPane").then((m) => ({ default: m.ChangesPane }))
);
const ContextInspectorPane = React.lazy(() =>
  import("./ContextInspectorPane").then((m) => ({ default: m.ContextInspectorPane }))
);
const FilesEditorPane = React.lazy(() =>
  import("./FilesEditorPane").then((m) => ({ default: m.FilesEditorPane }))
);
const MiniPaneRail = React.lazy(() =>
  import("./MiniPaneRail").then((m) => ({ default: m.MiniPaneRail }))
);
const SideChatPane = React.lazy(() =>
  import("./SideChatPane").then((m) => ({ default: m.SideChatPane }))
);
const SwarmOverviewPane = React.lazy(() =>
  import("./SwarmOverviewPane").then((m) => ({ default: m.SwarmOverviewPane }))
);
const TerminalPane = React.lazy(() =>
  import("./TerminalPane").then((m) => ({ default: m.TerminalPane }))
);

export const CodeWorkspace: React.FC = () => {
  const locale = useDesktopStore((s) => s.locale);
  const cwd = useDesktopStore((s) => s.cwd);
  const gitStatus = useDesktopStore((s) => s.gitStatus);
  const gitDiff = useDesktopStore((s) => s.gitDiff);
  const sessions = useDesktopStore((s) => s.sessions);
  const sessionMeta = useDesktopStore((s) => s.sessionMeta);
  const activeSessionId = useDesktopStore((s) => s.activeSessionId);
  const splitSessionId = useDesktopStore((s) => s.splitSessionId);
  const previewState = useDesktopStore((s) => s.previewState);
  const openPanes = useDesktopStore((s) => s.openPanes);
  const minimizedPanes = useDesktopStore((s) => s.minimizedPanes);
  const paneLayout = useDesktopStore((s) => s.paneLayout);
  const maximizedPane = useDesktopStore((s) => s.maximizedPane);
  const splitCompareRatio = useDesktopStore((s) => s.splitCompareRatio);
  const splitCompareSide = useDesktopStore((s) => s.splitCompareSide);
  const approvals = useDesktopStore((s) => s.approvals);
  const swarmsById = useDesktopStore((s) => s.swarmsById);
  const activeSwarmId = useDesktopStore((s) => s.activeSwarmId);

  const togglePane = useDesktopStore((s) => s.togglePane);
  const openPane = useDesktopStore((s) => s.openPane);
  const closePane = useDesktopStore((s) => s.closePane);
  const minimizePane = useDesktopStore((s) => s.minimizePane);
  const movePane = useDesktopStore((s) => s.movePane);
  const setSplitRatio = useDesktopStore((s) => s.setSplitRatio);
  const commitPaneLayout = useDesktopStore((s) => s.commitPaneLayout);
  const togglePaneSplitDirection = useDesktopStore((s) => s.togglePaneSplitDirection);
  const resetPaneLayout = useDesktopStore((s) => s.resetPaneLayout);
  const setSplitCompareRatio = useDesktopStore((s) => s.setSplitCompareRatio);
  const setMaximizedPane = useDesktopStore((s) => s.setMaximizedPane);
  const setSplitSessionId = useDesktopStore((s) => s.setSplitSessionId);

  const dockTriggerRef = useRef<HTMLButtonElement | null>(null);
  const dockPopoverRef = useRef<HTMLDivElement>(null);
  const [dockMenuPane, setDockMenuPane] = useState<WorkspacePaneId | null>(null);
  const [dockDialogPos, setDockDialogPos] = useState<{ top: number; left: number } | null>(null);
  const [miniSideHint, setMiniSideHint] = useState<{
    pane: SecondaryPaneId;
    side: "left" | "right";
    seq: number;
  } | null>(null);

  const t = useT(locale);
  const drag = useWorkspaceDragAndResize({
    openPanes,
    paneLayout,
    movePane,
    setSplitRatio,
    commitPaneLayout,
    setSplitCompareRatio
  });

  const handleMinimizePane = useCallback(
    (pane: SecondaryPaneId) => {
      if (getPaneDockSide(paneLayout, pane) === "left") {
        setMiniSideHint((prev) => ({ pane, side: "left", seq: (prev?.seq ?? 0) + 1 }));
      }
      minimizePane(pane);
    },
    [minimizePane, paneLayout]
  );

  const calcDockDialogPos = useCallback((rect: DOMRect) => {
    const winW = typeof window !== "undefined" ? window.innerWidth : 1280;
    const winH = typeof window !== "undefined" ? window.innerHeight : 800;
    return computeDockDialogPosition(rect, { width: winW, height: winH });
  }, []);

  // 关闭单个窗格停靠位置菜单（指针点击外部），Tab/Esc 与焦点归还交由 useFocusTrap 处理
  useEffect(() => {
    if (!dockMenuPane) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        dockPopoverRef.current &&
        !dockPopoverRef.current.contains(target) &&
        !dockTriggerRef.current?.contains(target)
      ) {
        setDockMenuPane(null);
      }
    };
    const onResize = () => {
      if (dockTriggerRef.current) {
        setDockDialogPos(calcDockDialogPos(dockTriggerRef.current.getBoundingClientRect()));
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("resize", onResize);
    };
  }, [calcDockDialogPos, dockMenuPane]);

  useFocusTrap(dockPopoverRef, {
    active: dockMenuPane !== null,
    onEscape: () => setDockMenuPane(null)
  });

  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null;
  const splitSession = splitSessionId ? sessions.find((s) => s.id === splitSessionId) ?? null : null;
  const sessionTitle = activeSession
    ? resolveSessionDisplayTitle(activeSession, sessionMeta[activeSession.id]?.customName)
    : t("vm.workspace.newSession");
  const splitTitle = splitSession
    ? resolveSessionDisplayTitle(splitSession, sessionMeta[splitSession.id]?.customName)
    : splitSessionId?.slice(0, 8) ?? "";
  const projectName = cwd ? cwd.split(/[/\\]/).filter(Boolean).pop() ?? cwd : "Equaxis";
  const branchName = gitStatus?.isRepo ? gitStatus.branch || "HEAD" : activeSession?.branch ?? "";

  const trackedDiffSummary = useMemo(() => summarizeTrackedDiff(gitDiff, gitStatus), [gitDiff, gitStatus]);
  const addedCount = trackedDiffSummary.added;
  const removedCount = trackedDiffSummary.removed;
  const hasDiffChanges =
    addedCount > 0 || removedCount > 0 || trackedDiffSummary.trackedFilesCount > 0;
  const hasSecondaryOpen = openPanes.some((p) => p !== "chat") || minimizedPanes.length > 0;
  const isMultiPane = openPanes.length > 1;

  const validMaximizedPane = useMemo(
    () => resolveValidMaximizedPane(maximizedPane, openPanes, sessions, sessionMeta),
    [maximizedPane, openPanes, sessions, sessionMeta]
  );

  useEffect(() => {
    if (maximizedPane && !validMaximizedPane) {
      setMaximizedPane(null);
    }
  }, [maximizedPane, setMaximizedPane, validMaximizedPane]);

  const { swarmTotalCount, swarmWorkingCount } = summarizeWorkspaceSwarm({
    swarmsById,
    activeSwarmId,
    activeSessionId,
    sessions
  });
  const securityApprovals = approvals.filter((item) => !isAskUserApprovalItem(item));

  const focusOrOpenChatPane = useCallback(() => {
    if (!openPanes.includes("chat")) {
      openPane("chat");
    }
    if (validMaximizedPane && validMaximizedPane !== "chat") {
      setMaximizedPane(null);
    }
    if (typeof window !== "undefined") {
      window.requestAnimationFrame(() => {
        const chatEl = drag.paneElementRefs.current.get("chat");
        chatEl?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
        const focusTarget = chatEl?.querySelector<HTMLElement>(
          '[data-testid="chat-approvals-bar"] button, textarea, [data-testid="composer-input"]'
        );
        focusTarget?.focus?.();
      });
    }
  }, [drag.paneElementRefs, openPane, openPanes, setMaximizedPane, validMaximizedPane]);

  const renderPaneContent = (pane: WorkspacePaneId) => {
    const tileSessionId = extractSessionPaneId(pane);
    if (tileSessionId) {
      return (
        <ChatThreadPaneSlot
          sessionId={tileSessionId}
          isWorkspaceTile
          findScopeId={`code-tile:${pane}`}
          isPrimaryFindPane={false}
        />
      );
    }
    switch (pane) {
      case "chat":
        if (splitSessionId && !openPanes.includes(makeSessionPaneId(splitSessionId))) {
          return (
            <WorkspaceSplitChatCompare
              splitSessionId={splitSessionId}
              splitCompareRatio={splitCompareRatio}
              splitCompareSide={splitCompareSide}
              resizeDrag={drag.resizeDrag}
              t={t}
              onSetSplitCompareRatio={setSplitCompareRatio}
              onStartResizeDrag={drag.setResizeDrag}
              onCloseSplit={() => setSplitSessionId(null)}
            />
          );
        }
        return <ChatThreadPaneSlot isWorkspaceTile={isMultiPane} findScopeId="code-primary" isPrimaryFindPane />;
      case "diff":
        return <ChangesPane />;
      case "files":
        return <FilesEditorPane />;
      case "terminal":
        return <TerminalPane />;
      case "preview":
        return <AppPreviewPane />;
      case "sidechat":
        return <SideChatPane />;
      case "inspector":
        return <ContextInspectorPane />;
      case "swarm":
        return <SwarmOverviewPane />;
    }
  };

  const renderLeafPane = (rawPaneId: WorkspacePaneId) => {
    const isStackedHost = Boolean(
      !validMaximizedPane &&
        drag.adaptiveView.hostPane === rawPaneId &&
        drag.adaptiveView.stackedPanes.length > 1
    );
    const paneId =
      isStackedHost && drag.adaptiveView.activeStackedPane
        ? drag.adaptiveView.activeStackedPane
        : rawPaneId;
    const meta = getPaneMeta(paneId, locale, sessions, sessionMeta, activeSessionId);
    const isMax = maximizedPane === paneId;
    const isCardShell = isMultiPane || isMax;
    const showHeader = paneId !== "chat" || isCardShell;
    const isSourceDragging = drag.paneDrag?.active && drag.paneDrag.sourcePane === paneId;
    const isDockMenuOpen = dockMenuPane === paneId;
    const activeDockSide = isDockMenuOpen ? getPaneDockSide(paneLayout, paneId) : null;
    const keepTerminalAlive = isStackedHost && drag.adaptiveView.stackedPanes.includes("terminal");

    return (
      <div
        key={isStackedHost ? `stacked-host:${rawPaneId}` : paneId}
        ref={drag.registerPaneElement(paneId)}
        data-pane-id={paneId}
        data-testid={`pane-wrapper-${paneId}`}
        className={`relative flex h-full w-full min-h-0 min-w-0 flex-col transition-opacity ${
          paneId !== "chat" ? "eq-pane-enter" : ""
        } ${isDockMenuOpen ? "z-30 overflow-visible" : "overflow-hidden"} ${
          isCardShell
            ? paneId === "chat"
              ? "rounded-xl border border-[var(--accent-primary)]/45 bg-[var(--bg-surface)]/85"
              : "rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/85"
            : ""
        } ${isSourceDragging ? "opacity-55" : ""}`}
      >
        {showHeader && (
          <div
            data-testid={`pane-header-${paneId}`}
            onPointerDown={(e) => {
              if (e.button !== 0 || isMax) return;
              const target = e.target as HTMLElement | null;
              if (target?.closest("button, a, input, select, [role='menuitem']")) return;
              try {
                e.currentTarget.setPointerCapture(e.pointerId);
              } catch {
                // catch-ok: 忽略不支持 pointer capture 的环境，不影响面板标题栏拖拽交互
              }
              setDockMenuPane(null);
              drag.setPaneDrag({
                sourcePane: paneId,
                startX: e.clientX,
                startY: e.clientY,
                currentX: e.clientX,
                currentY: e.clientY,
                active: false
              });
            }}
            className={`@container relative flex h-[34px] shrink-0 items-center justify-between gap-1.5 overflow-hidden px-2 select-none ${
              isCardShell
                ? "bg-transparent"
                : "border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)]"
            } ${isMax ? "" : "cursor-grab active:cursor-grabbing"}`}
          >
            <div className="flex shrink-0 items-center gap-1.5">
              {!isMax && <GripVertical className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />}
              {meta.icon}
              <span className="hidden truncate text-[12px] font-medium text-[var(--text-primary)] @[440px]:inline">
                {meta.title}
              </span>
            </div>

            <div
              ref={drag.registerPaneHeaderSlot(paneId)}
              className="flex min-w-0 flex-1 items-center justify-between gap-1.5 overflow-hidden"
            />

            <div className="relative flex shrink-0 items-center gap-0.5 border-l border-[var(--border-subtle)]/70 pl-1">
              {(isMultiPane || isMax) && (
                <div className="relative">
                  <button
                    type="button"
                    data-testid={`pane-dock-btn-${paneId}`}
                    onClick={(e) => {
                      if (isDockMenuOpen) {
                        setDockMenuPane(null);
                        setDockDialogPos(null);
                      } else {
                        dockTriggerRef.current = e.currentTarget;
                        setDockDialogPos(calcDockDialogPos(e.currentTarget.getBoundingClientRect()));
                        setDockMenuPane(paneId);
                      }
                    }}
                    aria-haspopup="menu"
                    aria-expanded={isDockMenuOpen}
                    aria-label={t("a11y.paneLayoutActions")}
                    title={t("a11y.paneLayoutActions")}
                    className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors ${
                      isDockMenuOpen
                        ? "bg-[var(--bg-active)] text-[var(--accent-primary)]"
                        : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <LayoutGrid className="h-3.5 w-3.5" />
                  </button>

                  {isDockMenuOpen && (() => {
                    const dialogNode = (
                      <div
                        ref={dockPopoverRef}
                        role="dialog"
                        aria-modal="true"
                        aria-label={t("a11y.paneActions")}
                        data-testid={`pane-dock-dialog-${paneId}`}
                        className={
                          dockDialogPos && typeof document !== "undefined"
                            ? "fixed z-[60] w-[216px] rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-2"
                            : "absolute right-0 top-full z-[60] mt-1.5 w-[216px] rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-2"
                        }
                        style={
                          dockDialogPos && typeof document !== "undefined"
                            ? { top: dockDialogPos.top, left: dockDialogPos.left, boxShadow: "var(--shadow-popover)" }
                            : { boxShadow: "var(--shadow-popover)" }
                        }
                      >
                        <WorkspaceDockMenuContent
                          paneId={paneId}
                          isMultiPane={isMultiPane}
                          isMax={isMax}
                          activeDockSide={activeDockSide}
                          t={t}
                          onMovePane={(id, zone) => movePane(id, null, zone)}
                          onToggleMaximize={setMaximizedPane}
                          onMinimizePane={handleMinimizePane}
                          onToggleSplitDirection={togglePaneSplitDirection}
                          onResetLayout={resetPaneLayout}
                          onCloseMenu={() => setDockMenuPane(null)}
                        />
                      </div>
                    );
                    return typeof document !== "undefined" ? createPortal(dialogNode, document.body) : dialogNode;
                  })()}
                </div>
              )}

              {isMax && (
                <button
                  type="button"
                  onClick={() => setMaximizedPane(null)}
                  aria-label={t("a11y.restorePane")}
                  title={t("a11y.restorePane")}
                  className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <EqIcon name="minimize-2" size={14} className="h-3.5 w-3.5" />
                </button>
              )}

              {isMultiPane && (
                <button
                  type="button"
                  onClick={() => closePane(paneId)}
                  aria-label={t("a11y.closePane")}
                  title={t("a11y.closePane")}
                  className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>
        )}

        {isStackedHost && (
          <WorkspaceStackedTabsBar
            stackedPanes={drag.adaptiveView.stackedPanes}
            activePaneId={paneId}
            locale={locale}
            sessions={sessions}
            sessionMeta={sessionMeta}
            activeSessionId={activeSessionId}
            t={t}
            onSelectPane={drag.setActiveStackedPane}
            onClosePane={closePane}
          />
        )}

        <div
          className={`flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden ${
            isCardShell
              ? "mx-1.5 mb-1.5 rounded-[10px] border border-[var(--border-subtle)]/70 bg-[var(--bg-canvas)]"
              : ""
          }`}
        >
          {keepTerminalAlive ? (
            <>
              <div
                key="stacked-terminal-slot"
                data-testid={paneId === "terminal" ? undefined : "stacked-pane-keepalive-terminal"}
                aria-hidden={paneId === "terminal" ? undefined : true}
                className={
                  paneId === "terminal"
                    ? "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
                    : "hidden"
                }
              >
                <PaneErrorBoundary
                  paneId="terminal"
                  paneTitle={
                    paneId === "terminal"
                      ? meta.title
                      : getPaneMeta("terminal", locale, sessions, sessionMeta, activeSessionId, false).title
                  }
                  locale={locale}
                  resetKey={`terminal:${activeSessionId ?? ""}`}
                >
                  <Suspense fallback={null}>
                    <TerminalPane />
                  </Suspense>
                </PaneErrorBoundary>
              </div>
              {paneId !== "terminal" && (
                <PaneHeaderSlotContext.Provider value={drag.paneHeaderSlots[paneId] ?? null}>
                  <PaneErrorBoundary
                    paneId={paneId}
                    paneTitle={meta.title}
                    locale={locale}
                    resetKey={`${paneId}:${activeSessionId ?? ""}`}
                  >
                    <Suspense fallback={null}>{renderPaneContent(paneId)}</Suspense>
                  </PaneErrorBoundary>
                </PaneHeaderSlotContext.Provider>
              )}
            </>
          ) : (
            <PaneHeaderSlotContext.Provider value={drag.paneHeaderSlots[paneId] ?? null}>
              <PaneErrorBoundary
                paneId={paneId}
                paneTitle={meta.title}
                locale={locale}
                resetKey={`${paneId}:${activeSessionId ?? ""}`}
              >
                <Suspense fallback={null}>{renderPaneContent(paneId)}</Suspense>
              </PaneErrorBoundary>
            </PaneHeaderSlotContext.Provider>
          )}
        </div>
      </div>
    );
  };

  const draggingMeta = drag.paneDrag?.active
    ? getPaneMeta(drag.paneDrag.sourcePane, locale, sessions, sessionMeta, activeSessionId)
    : null;

  const swarmToggleSlot =
    swarmTotalCount > 0 || openPanes.includes("swarm") ? (
      <button
        type="button"
        data-testid="workspace-swarm-toggle-btn"
        onClick={() => togglePane("swarm")}
        title={t("vm.workspace.toggleSwarmTitle")}
        className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-[11.5px] font-medium transition-all duration-150 active:scale-[0.95] ${
          openPanes.includes("swarm")
            ? "bg-[var(--bg-active)] text-[var(--accent-primary)]"
            : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        }`}
      >
        <WorkspacePaneIcon pane="swarm" size={14} active={openPanes.includes("swarm")} className="h-3.5 w-3.5" />
        <span className="hidden sm:inline">Swarm</span>
        {swarmTotalCount > 0 && (
          <span className="rounded-full bg-[var(--accent-soft)] px-1.5 py-0.2 font-mono text-[10px] tabular-nums text-[var(--accent-primary)]">
            {swarmWorkingCount}/{swarmTotalCount}
          </span>
        )}
      </button>
    ) : null;

  return (
    <div className="flex h-full min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]">
      <WorkspaceHeaderBar
        sessionTitle={sessionTitle}
        projectName={projectName}
        branchName={branchName}
        splitSessionId={splitSessionId}
        splitTitle={splitTitle}
        securityApprovalsCount={securityApprovals.length}
        cwd={cwd}
        locale={locale}
        openPanes={openPanes}
        minimizedPanes={minimizedPanes}
        hasSecondaryOpen={hasSecondaryOpen}
        isMultiPane={isMultiPane}
        hasDiffChanges={hasDiffChanges}
        addedCount={addedCount}
        removedCount={removedCount}
        previewRunning={previewState?.status === "running"}
        swarmWorkingCount={swarmWorkingCount}
        swarmTotalCount={swarmTotalCount}
        t={t}
        swarmToggleSlot={swarmToggleSlot}
        onCloseSplit={() => setSplitSessionId(null)}
        onFocusOrOpenChatPane={focusOrOpenChatPane}
        onTogglePane={togglePane}
        onResetPaneLayout={resetPaneLayout}
      />

      {/* Recursive Binary Split Workspace Container */}
      <div
        ref={drag.containerRef}
        data-workspace-drop-root="true"
        className={`relative flex min-h-0 flex-1 overflow-hidden ${
          isMultiPane || maximizedPane ? "p-1.5" : ""
        } ${drag.resizeDrag?.active || drag.paneDrag?.active ? "select-none" : ""}`}
      >
        {validMaximizedPane ? (
          renderLeafPane(validMaximizedPane)
        ) : (
          <WorkspaceSplitNode
            node={drag.adaptiveView.layout}
            availW={drag.workspaceSize.width}
            availH={drag.workspaceSize.height}
            resizeDrag={drag.resizeDrag}
            t={t}
            onSetSplitRatio={setSplitRatio}
            onDismissDockMenu={() => setDockMenuPane(null)}
            onStartResizeDrag={drag.setResizeDrag}
            renderLeafPane={renderLeafPane}
          />
        )}

        {/* 左右双侧自动整理悬浮预览轨 */}
        {!validMaximizedPane && minimizedPanes.length > 0 && (
          <Suspense fallback={null}>
            <MiniPaneRail latestSideHint={miniSideHint} />
          </Suspense>
        )}

        <WorkspaceDragOverlays
          locale={locale}
          dropTarget={drag.dropTarget}
          paneDrag={drag.paneDrag}
          draggingMeta={draggingMeta}
          resizeDrag={drag.resizeDrag}
        />
      </div>
    </div>
  );
};
