import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  Columns2,
  FileCode2,
  GitCompare,
  Globe,
  GripVertical,
  Maximize2,
  Minimize2,
  PanelRight,
  ShieldAlert,
  StickyNote,
  TerminalSquare,
  X
} from "lucide-react";
import type { WorkspacePaneId } from "@shared/protocol";
import { useDesktopStore } from "../store/useDesktopStore";
import { AppPreviewPane } from "./AppPreviewPane";
import { ChangesPane } from "./ChangesPane";
import { ChatThreadPane } from "./ChatThreadPane";
import { FilesEditorPane } from "./FilesEditorPane";
import { SideChatPane } from "./SideChatPane";
import { TerminalPane } from "./TerminalPane";

interface SplitDragState {
  leftPane: WorkspacePaneId;
  rightPane: WorkspacePaneId;
  startX: number;
  startLeftWidth: number;
  startRightWidth: number;
}

function getPaneMeta(
  pane: WorkspacePaneId,
  locale: "zh" | "en"
): { title: string; icon: React.ReactNode } {
  switch (pane) {
    case "diff":
      return {
        title: locale === "zh" ? "Changes · 代码变更" : "Changes",
        icon: <GitCompare className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
      };
    case "files":
      return {
        title: locale === "zh" ? "Files · 文件与编辑" : "Files",
        icon: <FileCode2 className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
      };
    case "terminal":
      return {
        title: locale === "zh" ? "Terminal · 集成终端" : "Terminal",
        icon: <TerminalSquare className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
      };
    case "preview":
      return {
        title: locale === "zh" ? "Preview · 应用预览" : "Preview",
        icon: <Globe className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
      };
    case "sidechat":
      return {
        title: "Side chat",
        icon: <StickyNote className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
      };
    case "chat":
      return {
        title: "Chat",
        icon: null
      };
  }
}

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
  const paneOrder = useDesktopStore((s) => s.paneOrder);
  const paneWidths = useDesktopStore((s) => s.paneWidths);
  const maximizedPane = useDesktopStore((s) => s.maximizedPane);
  const approvals = useDesktopStore((s) => s.approvals);

  const togglePane = useDesktopStore((s) => s.togglePane);
  const closePane = useDesktopStore((s) => s.closePane);
  const reorderPanes = useDesktopStore((s) => s.reorderPanes);
  const setPaneWidth = useDesktopStore((s) => s.setPaneWidth);
  const setMaximizedPane = useDesktopStore((s) => s.setMaximizedPane);
  const setSplitSessionId = useDesktopStore((s) => s.setSplitSessionId);

  const containerRef = useRef<HTMLDivElement>(null);
  const paneMenuRef = useRef<HTMLDivElement>(null);
  const [paneMenuOpen, setPaneMenuOpen] = useState(false);
  const [containerWidth, setContainerWidth] = useState<number>(1100);
  const [splitDrag, setSplitDrag] = useState<SplitDragState | null>(null);
  const [draggingPane, setDraggingPane] = useState<WorkspacePaneId | null>(null);
  const [dropTargetPane, setDropTargetPane] = useState<WorkspacePaneId | null>(null);

  useEffect(() => {
    if (!paneMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (paneMenuRef.current && !paneMenuRef.current.contains(e.target as Node)) {
        setPaneMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setPaneMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [paneMenuOpen]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    setContainerWidth(el.clientWidth || 1100);
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.contentRect.width > 0) {
          setContainerWidth(entry.contentRect.width);
        }
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const orderedOpenPanes = useMemo(() => {
    const base = openPanes.length > 0 ? openPanes : (["chat"] as WorkspacePaneId[]);
    return [...base].sort((a, b) => {
      const ia = paneOrder.indexOf(a);
      const ib = paneOrder.indexOf(b);
      return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
    });
  }, [openPanes, paneOrder]);

  const renderedPanes = useMemo(() => {
    if (maximizedPane && orderedOpenPanes.includes(maximizedPane)) {
      return [maximizedPane];
    }
    return orderedOpenPanes;
  }, [maximizedPane, orderedOpenPanes]);

  // Identify which single pane acts as flex-1 fluid center
  const flexPane: WorkspacePaneId | null = useMemo(() => {
    if (renderedPanes.length <= 1) return renderedPanes[0] ?? "chat";
    if (renderedPanes.includes("chat")) return "chat";
    return renderedPanes[0];
  }, [renderedPanes]);

  // Compute clamped pixel widths for fixed panes so flexPane keeps >= 320px
  const effectiveFixedWidths = useMemo(() => {
    const map: Partial<Record<WorkspacePaneId, number>> = {};
    if (renderedPanes.length <= 1) return map;

    const fixedPanes = renderedPanes.filter((p) => p !== flexPane);
    const splitterSpace = (renderedPanes.length - 1) * 4;
    const minFlexWidth = flexPane === "chat" ? 340 : 280;
    const maxFixedTotal = Math.max(240, containerWidth - minFlexWidth - splitterSpace);
    const requestedTotal = fixedPanes.reduce((sum, p) => sum + (paneWidths[p] ?? 420), 0);

    if (requestedTotal <= maxFixedTotal || requestedTotal === 0) {
      for (const p of fixedPanes) {
        map[p] = paneWidths[p] ?? 420;
      }
      return map;
    }

    const scale = maxFixedTotal / requestedTotal;
    for (const p of fixedPanes) {
      map[p] = Math.max(240, Math.floor((paneWidths[p] ?? 420) * scale));
    }
    return map;
  }, [containerWidth, flexPane, paneWidths, renderedPanes]);

  // Splitter drag mouse handlers
  useEffect(() => {
    if (!splitDrag) return;
    const onMouseMove = (e: MouseEvent) => {
      const dx = e.clientX - splitDrag.startX;
      if (splitDrag.leftPane === flexPane) {
        setPaneWidth(splitDrag.rightPane, splitDrag.startRightWidth - dx);
      } else if (splitDrag.rightPane === flexPane) {
        setPaneWidth(splitDrag.leftPane, splitDrag.startLeftWidth + dx);
      } else {
        setPaneWidth(splitDrag.leftPane, splitDrag.startLeftWidth + dx);
        setPaneWidth(splitDrag.rightPane, splitDrag.startRightWidth - dx);
      }
    };
    const onMouseUp = () => setSplitDrag(null);
    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
    return () => {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
    };
  }, [flexPane, setPaneWidth, splitDrag]);

  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null;
  const splitSession = splitSessionId
    ? sessions.find((s) => s.id === splitSessionId) ?? null
    : null;

  const sessionTitle = activeSession
    ? sessionMeta[activeSession.id]?.customName ||
      activeSession.name ||
      activeSession.firstMessage ||
      activeSession.id.slice(0, 8)
    : locale === "zh"
      ? "新建会话"
      : "New session";

  const splitTitle = splitSession
    ? sessionMeta[splitSession.id]?.customName ||
      splitSession.name ||
      splitSession.firstMessage ||
      splitSession.id.slice(0, 8)
    : splitSessionId?.slice(0, 8) ?? "";

  const projectName = cwd ? cwd.split(/[/\\]/).filter(Boolean).pop() ?? cwd : "Equaxis";
  const branchName = gitStatus?.isRepo
    ? gitStatus.branch || "HEAD"
    : activeSession?.branch ?? "";

  const addedCount = gitDiff?.added ?? gitStatus?.added ?? 0;
  const removedCount = gitDiff?.removed ?? gitStatus?.removed ?? 0;
  const hasDiffChanges = addedCount > 0 || removedCount > 0 || (gitDiff?.files?.length ?? 0) > 0;

  const hasSecondaryOpen = openPanes.some((p) => p !== "chat");
  const paneMenuItems: Array<{
    id: Exclude<WorkspacePaneId, "chat">;
    label: string;
    icon: React.ReactNode;
    shortcut?: string;
  }> = [
    { id: "diff", label: "Changes", icon: <GitCompare className="h-3.5 w-3.5" /> },
    { id: "files", label: "Files", icon: <FileCode2 className="h-3.5 w-3.5" /> },
    {
      id: "terminal",
      label: "Terminal",
      icon: <TerminalSquare className="h-3.5 w-3.5" />,
      shortcut: "Ctrl+`"
    },
    { id: "preview", label: "Preview", icon: <Globe className="h-3.5 w-3.5" /> },
    {
      id: "sidechat",
      label: "Side chat",
      icon: <StickyNote className="h-3.5 w-3.5" />,
      shortcut: "Ctrl+;"
    }
  ];

  const renderPaneContent = (pane: WorkspacePaneId) => {
    switch (pane) {
      case "chat":
        if (splitSessionId) {
          return (
            <div className="flex h-full min-w-0 flex-1 divide-x divide-[var(--border-subtle)] overflow-hidden">
              <div className="flex min-w-0 flex-1 overflow-hidden">
                <ChatThreadPane />
              </div>
              <div className="flex min-w-0 flex-1 overflow-hidden">
                <ChatThreadPane
                  sessionId={splitSessionId}
                  isSplitCompare
                  onCloseSplit={() => setSplitSessionId(null)}
                />
              </div>
            </div>
          );
        }
        return <ChatThreadPane />;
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
    }
  };

  return (
    <div className="flex h-full min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]">
      {/* 40px Session Toolbar */}
      <header className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 select-none">
        {/* Left: Active Session Title + Project · Branch + Split Badge */}
        <div className="flex min-w-0 items-center gap-2 overflow-hidden">
          <span className="truncate text-[13px] font-medium text-[var(--text-primary)]">
            {sessionTitle}
          </span>
          <span className="hidden truncate font-mono text-[11px] text-[var(--text-muted)] xl:inline">
            {projectName}
            {branchName ? ` · ${branchName}` : ""}
          </span>

          {splitSessionId && (
            <div className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--accent-primary)]/35 bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] text-[var(--text-primary)]">
              <Columns2 className="h-3 w-3 text-[var(--accent-primary)]" />
              <span className="max-w-[120px] truncate">{splitTitle}</span>
              <button
                type="button"
                onClick={() => setSplitSessionId(null)}
                title={locale === "zh" ? "退出分屏对比" : "Close split comparison"}
                className="ml-0.5 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          )}
        </div>

        {/* Right: Restrained Diff indicator + Pending Approvals Badge + Folded Workspace Panes Popover */}
        <div ref={paneMenuRef} className="relative flex shrink-0 items-center gap-1">
          {approvals.length > 0 && (
            <button
              type="button"
              onClick={() => togglePane("chat")}
              title={
                locale === "zh"
                  ? `存在 ${approvals.length} 项高危/沙箱提权待审批`
                  : `${approvals.length} pending approval(s)`
              }
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-[var(--status-warn)]/45 bg-[var(--status-warn-soft)] px-2 text-[11px] font-medium text-[var(--status-warn)] hover:bg-[var(--status-warn)]/15"
            >
              <ShieldAlert className="h-3.5 w-3.5" />
              <span className="tabular-nums">
                {locale === "zh" ? `${approvals.length} 待审批` : `${approvals.length} pending`}
              </span>
            </button>
          )}
          {hasDiffChanges && (
            <button
              type="button"
              onClick={() => togglePane("diff")}
              title={locale === "zh" ? "查看代码变更 Diff" : "View Changes Diff"}
              className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-2 font-mono text-[11.5px] tabular-nums transition-colors ${
                openPanes.includes("diff")
                  ? "bg-[var(--bg-active)]"
                  : "hover:bg-[var(--bg-hover)]"
              }`}
            >
              <span className="text-[var(--diff-add-text)]">+{addedCount}</span>
              <span className="text-[var(--diff-del-text)]">-{removedCount}</span>
            </button>
          )}

          <button
            type="button"
            data-testid="workspace-panes-menu-btn"
            onClick={() => setPaneMenuOpen((v) => !v)}
            aria-haspopup="menu"
            aria-expanded={paneMenuOpen}
            title={locale === "zh" ? "工作区面板" : "Workspace panes"}
            className={`relative flex h-7 w-7 shrink-0 items-center justify-center rounded-md transition-colors ${
              paneMenuOpen || hasSecondaryOpen
                ? "bg-[var(--bg-hover)] text-[var(--text-primary)]"
                : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
          >
            <PanelRight className="h-3.5 w-3.5" />
            {hasSecondaryOpen && (
              <span className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-[var(--accent-primary)]" />
            )}
          </button>

          {paneMenuOpen && (
            <div
              role="menu"
              aria-label={locale === "zh" ? "工作区面板" : "Workspace panes"}
              className="absolute right-0 top-full z-40 mt-1.5 w-60 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5"
              style={{ boxShadow: "var(--shadow-popover)" }}
            >
              <div className="px-2.5 py-1 text-[10.5px] font-medium text-[var(--text-muted)]">
                {locale === "zh" ? "工作区面板" : "Workspace panes"}
              </div>

              <div className="space-y-0.5">
                {paneMenuItems.map((item) => {
                  const active = openPanes.includes(item.id);
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={active}
                      onClick={() => {
                        togglePane(item.id);
                        setPaneMenuOpen(false);
                      }}
                      className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] transition-colors ${
                        active
                          ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                          : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      <span className="flex items-center gap-2">
                        <span className={active ? "text-[var(--accent-primary)]" : ""}>
                          {item.icon}
                        </span>
                        <span className="font-medium">{item.label}</span>
                        {item.id === "preview" && previewState?.status === "running" && (
                          <span className="h-1.5 w-1.5 rounded-full bg-[var(--status-ok)]" />
                        )}
                      </span>

                      <span className="flex items-center gap-1.5">
                        {item.id === "diff" && hasDiffChanges && (
                          <span className="font-mono text-[10.5px] tabular-nums">
                            <span className="text-[var(--diff-add-text)]">+{addedCount}</span>{" "}
                            <span className="text-[var(--diff-del-text)]">-{removedCount}</span>
                          </span>
                        )}
                        {item.shortcut && (
                          <span className="font-mono text-[10px] text-[var(--text-muted)]">
                            {item.shortcut}
                          </span>
                        )}
                        {active && (
                          <Check className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </header>

      {/* Modular Horizontal Drag-Reorderable & Resizable Panes Container */}
      <div
        ref={containerRef}
        className={`relative flex min-h-0 flex-1 overflow-hidden ${
          splitDrag ? "select-none" : ""
        }`}
      >
        {renderedPanes.map((paneId, idx) => {
          const isFlex = renderedPanes.length === 1 || paneId === flexPane;
          const isMax = maximizedPane === paneId;
          const fixedWidth = !isFlex ? effectiveFixedWidths[paneId] ?? 420 : undefined;
          const meta = getPaneMeta(paneId, locale);
          const isDropTarget = dropTargetPane === paneId && draggingPane !== paneId;

          const nextPane = renderedPanes[idx + 1];

          return (
            <React.Fragment key={paneId}>
              <div
                style={isFlex ? undefined : { width: fixedWidth }}
                onDragOver={(e) => {
                  if (draggingPane && draggingPane !== paneId) {
                    e.preventDefault();
                    e.dataTransfer.dropEffect = "move";
                    if (dropTargetPane !== paneId) {
                      setDropTargetPane(paneId);
                    }
                  }
                }}
                onDragLeave={() => {
                  if (dropTargetPane === paneId) {
                    setDropTargetPane(null);
                  }
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  const from =
                    (e.dataTransfer.getData("text/plain") as WorkspacePaneId) || draggingPane;
                  if (from && from !== paneId) {
                    reorderPanes(from, paneId);
                  }
                  setDraggingPane(null);
                  setDropTargetPane(null);
                }}
                className={`relative flex h-full min-w-0 flex-col overflow-hidden ${
                  isFlex ? "flex-1" : "shrink-0"
                } ${
                  isDropTarget ? "ring-2 ring-inset ring-[var(--accent-primary)]/75" : ""
                }`}
              >
                {/* Non-chat Panes get sleek Draggable Header Bar */}
                {paneId !== "chat" && (
                  <div
                    draggable
                    onDragStart={(e) => {
                      e.dataTransfer.setData("text/plain", paneId);
                      e.dataTransfer.effectAllowed = "move";
                      setDraggingPane(paneId);
                    }}
                    onDragEnd={() => {
                      setDraggingPane(null);
                      setDropTargetPane(null);
                    }}
                    className="flex h-9 shrink-0 cursor-grab items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-2.5 select-none active:cursor-grabbing"
                  >
                    <div className="flex min-w-0 items-center gap-1.5">
                      <GripVertical className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                      {meta.icon}
                      <span className="truncate text-[12px] font-medium text-[var(--text-primary)]">
                        {meta.title}
                      </span>
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onClick={() => setMaximizedPane(isMax ? null : paneId)}
                        title={
                          isMax
                            ? locale === "zh"
                              ? "还原窗格"
                              : "Restore pane"
                            : locale === "zh"
                              ? "最大化窗格"
                              : "Maximize pane"
                        }
                        className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        {isMax ? (
                          <Minimize2 className="h-3.5 w-3.5" />
                        ) : (
                          <Maximize2 className="h-3.5 w-3.5" />
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={() => closePane(paneId)}
                        title={locale === "zh" ? "关闭窗格" : "Close pane"}
                        className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                )}

                {/* Pane Body */}
                <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                  {renderPaneContent(paneId)}
                </div>
              </div>

              {/* Resizable Vertical Splitter between Adjacent Panes */}
              {nextPane && (
                <div
                  role="separator"
                  aria-orientation="vertical"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    setSplitDrag({
                      leftPane: paneId,
                      rightPane: nextPane,
                      startX: e.clientX,
                      startLeftWidth: effectiveFixedWidths[paneId] ?? paneWidths[paneId] ?? 500,
                      startRightWidth:
                        effectiveFixedWidths[nextPane] ?? paneWidths[nextPane] ?? 440
                    });
                  }}
                  className="w-1 shrink-0 cursor-col-resize bg-[var(--border-subtle)]/70 transition-colors hover:bg-[var(--accent-primary)]/70"
                />
              )}
            </React.Fragment>
          );
        })}

        {/* Transparent overlay while dragging splitters so iframes/xterm don't capture pointer */}
        {splitDrag && <div className="fixed inset-0 z-40 cursor-col-resize" />}
      </div>
    </div>
  );
};
