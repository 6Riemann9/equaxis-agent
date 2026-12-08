import React, { useEffect, useMemo, useRef, useState } from "react";
import { GripVertical, Maximize2, Minimize2, X } from "lucide-react";
import type { WorkspacePaneId } from "@shared/protocol";
import { resolveSessionDisplayTitle } from "@shared/session-naming";
import { useT } from "../../lib/i18n";
import {
  computeDropTarget,
  getZoneLabel,
  type PaneDragState,
  type ResizeDragState
} from "../../lib/pane-drop-target";
import { clampRatio, collectPanes, extractSessionPaneId, type SplitLayoutNode } from "../../lib/split-layout";
import { useDesktopStore } from "../../store/useDesktopStore";
import { ChatThreadPane } from "../ChatThreadPane";
import { NerdChatStreamIcon } from "../NerdIcons";
import { PaneErrorBoundary } from "../ui/PaneErrorBoundary";

/**
 * Chat 模式多会话平铺树渲染器：支持 2/3/4+ 对话窗格任意方向切分、拖拽停靠互换、分隔条缩放与单窗格最大化/关闭。
 */
export const ChatSplitWorkspace: React.FC = () => {
  const locale = useDesktopStore((s) => s.locale);
  const sessions = useDesktopStore((s) => s.sessions);
  const sessionMeta = useDesktopStore((s) => s.sessionMeta);
  const activeSessionId = useDesktopStore((s) => s.activeSessionId);
  const chatPaneLayout = useDesktopStore((s) => s.chatPaneLayout);
  const chatMaximizedPane = useDesktopStore((s) => s.chatMaximizedPane);
  const moveChatPane = useDesktopStore((s) => s.moveChatPane);
  const closeChatPane = useDesktopStore((s) => s.closeChatPane);
  const setChatSplitRatio = useDesktopStore((s) => s.setChatSplitRatio);
  const setChatMaximizedPane = useDesktopStore((s) => s.setChatMaximizedPane);

  const t = useT(locale);
  const containerRef = useRef<HTMLDivElement>(null);
  const paneElementRefs = useRef<Map<WorkspacePaneId, HTMLElement>>(new Map());
  const [resizeDrag, setResizeDrag] = useState<ResizeDragState | null>(null);
  const resizeDragRef = useRef(resizeDrag);
  resizeDragRef.current = resizeDrag;
  const hasResize = Boolean(resizeDrag);

  const [paneDrag, setPaneDrag] = useState<PaneDragState | null>(null);
  const paneDragRef = useRef(paneDrag);
  paneDragRef.current = paneDrag;
  const isPaneDragging = Boolean(paneDrag);

  useEffect(() => {
    if (!hasResize) return;
    const onMove = (e: PointerEvent) => {
      const current = resizeDragRef.current;
      if (!current) return;
      const delta =
        current.direction === "horizontal"
          ? Math.abs(e.clientX - current.startClientX)
          : Math.abs(e.clientY - current.startClientY);
      if (!current.active && delta < 2) return;
      const rect = current.containerEl.getBoundingClientRect();
      const raw =
        current.direction === "horizontal"
          ? (e.clientX - rect.left) / Math.max(1, rect.width)
          : (e.clientY - rect.top) / Math.max(1, rect.height);
      const nextRatio = clampRatio(raw);
      const updated = { ...current, active: true, currentRatio: nextRatio };
      resizeDragRef.current = updated;
      setResizeDrag(updated);
      setChatSplitRatio(current.splitId, nextRatio);
    };
    const onUp = () => {
      resizeDragRef.current = null;
      setResizeDrag(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onUp();
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    window.addEventListener("blur", onUp);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      window.removeEventListener("blur", onUp);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [hasResize, setChatSplitRatio]);

  useEffect(() => {
    if (!isPaneDragging) return;
    const onMove = (e: PointerEvent) => {
      setPaneDrag((prev) => {
        if (!prev) return null;
        const moved = Math.hypot(e.clientX - prev.startX, e.clientY - prev.startY);
        return { ...prev, currentX: e.clientX, currentY: e.clientY, active: prev.active || moved >= 6 };
      });
    };
    const onUp = (e: PointerEvent) => {
      const drag = paneDragRef.current;
      if (drag?.active) {
        const preview = computeDropTarget(
          e.clientX,
          e.clientY,
          drag.sourcePane,
          containerRef.current,
          paneElementRefs.current
        );
        if (preview) moveChatPane(drag.sourcePane, preview.targetPane, preview.zone);
      }
      setPaneDrag(null);
    };
    const onCancel = () => {
      setPaneDrag(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCancel();
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("blur", onCancel);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("blur", onCancel);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [isPaneDragging, moveChatPane]);

  const dropTarget = useMemo(() => {
    if (!paneDrag?.active) return null;
    return computeDropTarget(
      paneDrag.currentX,
      paneDrag.currentY,
      paneDrag.sourcePane,
      containerRef.current,
      paneElementRefs.current
    );
  }, [paneDrag]);

  const registerPaneRef = (paneId: WorkspacePaneId) => (el: HTMLElement | null) => {
    if (el) paneElementRefs.current.set(paneId, el);
    else paneElementRefs.current.delete(paneId);
  };

  const getTitle = (paneId: WorkspacePaneId): string => {
    const sid = paneId === "chat" ? activeSessionId : extractSessionPaneId(paneId);
    if (!sid) return t("sx.sidebar.chatUntitled");
    const target = sessions.find((s) => s.id === sid);
    return target
      ? resolveSessionDisplayTitle(target, sessionMeta[target.id]?.customName)
      : sid.slice(0, 8);
  };

  const renderLeaf = (paneId: WorkspacePaneId) => {
    const sid = paneId === "chat" ? undefined : extractSessionPaneId(paneId) ?? undefined;
    const isMax = chatMaximizedPane === paneId;
    const title = getTitle(paneId);
    const isSourceDragging = paneDrag?.active && paneDrag.sourcePane === paneId;

    return (
      <div
        key={paneId}
        ref={registerPaneRef(paneId)}
        data-pane-id={paneId}
        data-testid={`chat-split-leaf-${paneId}`}
        className={`relative flex h-full w-full min-h-0 min-w-0 flex-col overflow-hidden rounded-xl border bg-[var(--bg-surface)]/85 transition-opacity ${
          paneId === "chat"
            ? "border-[var(--accent-primary)]/45"
            : "border-[var(--border-subtle)]"
        } ${isSourceDragging ? "opacity-55" : ""}`}
      >
        <div
          onPointerDown={(e) => {
            if (e.button !== 0 || isMax) return;
            const target = e.target as HTMLElement | null;
            if (target?.closest("button, a, input, select")) return;
            try {
              e.currentTarget.setPointerCapture(e.pointerId);
            } catch {
              // catch-ok: 忽略不支持 pointer capture 的环境，不影响会话分屏拖拽交互
            }
            setPaneDrag({
              sourcePane: paneId,
              startX: e.clientX,
              startY: e.clientY,
              currentX: e.clientX,
              currentY: e.clientY,
              active: false
            });
          }}
          className={`flex h-[34px] shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)]/70 px-2.5 select-none ${
            isMax ? "" : "cursor-grab active:cursor-grabbing"
          }`}
        >
          <div className="flex min-w-0 items-center gap-1.5">
            {!isMax && <GripVertical className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />}
            <NerdChatStreamIcon className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
            <span className="truncate text-[12px] font-medium text-[var(--text-primary)]">
              {title}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              onClick={() => setChatMaximizedPane(isMax ? null : paneId)}
              aria-label={isMax ? t("vm.workspace.restore") : t("vm.workspace.maximize")}
              title={isMax ? t("vm.workspace.restore") : t("vm.workspace.maximize")}
              className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              {isMax ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
            </button>
            <button
              type="button"
              onClick={() => closeChatPane(paneId)}
              aria-label={t("a11y.closePane")}
              title={t("a11y.closePane")}
              className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <PaneErrorBoundary
            paneId={paneId}
            paneTitle={title}
            locale={locale}
            resetKey={`${paneId}:${sid ?? activeSessionId ?? ""}`}
          >
            <ChatThreadPane
              sessionId={sid}
              isWorkspaceTile
              composerMode="chat"
              findScopeId={`chat-split:${paneId}`}
              isPrimaryFindPane={paneId === "chat"}
            />
          </PaneErrorBoundary>
        </div>
      </div>
    );
  };

  const renderNode = (node: SplitLayoutNode): React.ReactNode => {
    if (node.type === "leaf") return renderLeaf(node.pane);
    const isHorizontal = node.direction === "horizontal";
    const isResizing = Boolean(resizeDrag?.active && resizeDrag.splitId === node.id);
    const pct = Math.round((isResizing && resizeDrag ? resizeDrag.currentRatio : node.ratio) * 100);
    return (
      <div
        key={node.id}
        className={`relative flex h-full w-full min-h-0 min-w-0 overflow-hidden ${
          isHorizontal ? "flex-row" : "flex-col"
        }`}
      >
        <div
          style={{
            flex: `${node.ratio} 1 0%`,
            minWidth: isHorizontal ? 140 : 0,
            minHeight: isHorizontal ? 0 : 110
          }}
          className="flex min-h-0 min-w-0 overflow-hidden"
        >
          {renderNode(node.first)}
        </div>
        <div
          role="separator"
          aria-orientation={isHorizontal ? "vertical" : "horizontal"}
          onDoubleClick={() => setChatSplitRatio(node.id, 0.5)}
          onPointerDown={(e) => {
            const parentEl = e.currentTarget.parentElement;
            if (!parentEl || e.button !== 0) return;
            e.preventDefault();
            try {
              e.currentTarget.setPointerCapture(e.pointerId);
            } catch {
              // catch-ok: 忽略不支持 pointer capture 的环境，不影响会话分屏拖拽交互
            }
            setResizeDrag({
              kind: "tree",
              splitId: node.id,
              direction: node.direction,
              containerEl: parentEl,
              currentRatio: node.ratio,
              startClientX: e.clientX,
              startClientY: e.clientY,
              active: false
            });
          }}
          title={t("vm.workspace.splitterResizeTitle")}
          className={`group relative z-10 shrink-0 select-none bg-transparent ${
            isHorizontal ? "w-1.5 cursor-col-resize" : "h-1.5 cursor-row-resize"
          }`}
        >
          <div
            className={`absolute flex items-center justify-center ${
              isHorizontal ? "inset-y-0 -left-[3px] -right-[3px]" : "inset-x-0 -top-[3px] -bottom-[3px]"
            }`}
          >
            <div
              className={`rounded-full transition-colors ${
                isHorizontal
                  ? `h-full ${isResizing ? "w-[2px] bg-[var(--accent-primary)]" : "w-0 bg-[var(--accent-primary)]/75 group-hover:w-[2px]"}`
                  : `w-full ${isResizing ? "h-[2px] bg-[var(--accent-primary)]" : "h-0 bg-[var(--accent-primary)]/75 group-hover:h-[2px]"}`
              }`}
            />
          </div>
          {isResizing && (
            <div
              style={{ boxShadow: "var(--shadow-popover)" }}
              className="pointer-events-none absolute top-1/2 left-1/2 z-50 -translate-x-1/2 -translate-y-1/2 whitespace-nowrap rounded-md border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-0.5 font-mono text-[10.5px] font-medium text-[var(--accent-primary)]"
            >
              {pct}% / {100 - pct}%
            </div>
          )}
        </div>
        <div
          style={{
            flex: `${1 - node.ratio} 1 0%`,
            minWidth: isHorizontal ? 140 : 0,
            minHeight: isHorizontal ? 0 : 110
          }}
          className="flex min-h-0 min-w-0 overflow-hidden"
        >
          {renderNode(node.second)}
        </div>
      </div>
    );
  };

  const validMaximizedPane = useMemo(() => {
    if (!chatMaximizedPane) return null;
    if (!collectPanes(chatPaneLayout).includes(chatMaximizedPane)) return null;
    const sid = extractSessionPaneId(chatMaximizedPane);
    if (sid) {
      const exists = sessions.some((s) => s.id === sid && !sessionMeta[s.id]?.archived);
      if (!exists) return null;
    }
    return chatMaximizedPane;
  }, [chatMaximizedPane, chatPaneLayout, sessions, sessionMeta]);

  useEffect(() => {
    if (chatMaximizedPane && !validMaximizedPane) {
      setChatMaximizedPane(null);
    }
  }, [chatMaximizedPane, setChatMaximizedPane, validMaximizedPane]);

  return (
    <div
      ref={containerRef}
      data-testid="chat-multi-split-root"
      data-workspace-drop-root="true"
      className="relative flex min-h-0 flex-1 overflow-hidden bg-[var(--bg-canvas)] p-1.5"
    >
      {validMaximizedPane ? renderLeaf(validMaximizedPane) : renderNode(chatPaneLayout)}
      {dropTarget && (
        <div
          style={{
            left: dropTarget.rect.left + 4,
            top: dropTarget.rect.top + 4,
            width: Math.max(0, dropTarget.rect.width - 8),
            height: Math.max(0, dropTarget.rect.height - 8)
          }}
          className="pointer-events-none absolute z-30 flex items-center justify-center rounded-xl border-2 border-[var(--accent-primary)] bg-[var(--accent-primary)]/14 backdrop-blur-[1px] transition-all duration-75"
        >
          <span
            style={{ boxShadow: "var(--shadow-popover)" }}
            className="rounded-lg border border-[var(--accent-primary)]/45 bg-[var(--bg-elevated)]/95 px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-primary)]"
          >
            {getZoneLabel(dropTarget.zone, locale)}
          </span>
        </div>
      )}
      {paneDrag?.active && (
        <div
          style={{
            left: paneDrag.currentX + 14,
            top: paneDrag.currentY + 14,
            boxShadow: "var(--shadow-popover)"
          }}
          className="pointer-events-none fixed z-50 flex items-center gap-2 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-primary)]"
        >
          <NerdChatStreamIcon className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
          <span className="font-medium">{getTitle(paneDrag.sourcePane)}</span>
          {dropTarget && (
            <span className="text-[11px] text-[var(--accent-primary)]">
              · {getZoneLabel(dropTarget.zone, locale)}
            </span>
          )}
        </div>
      )}
      {resizeDrag?.active && (
        <div
          className={`fixed inset-0 z-40 ${
            resizeDrag.direction === "horizontal" ? "cursor-col-resize" : "cursor-row-resize"
          }`}
        />
      )}
      {paneDrag?.active && <div className="fixed inset-0 z-40 cursor-grabbing" />}
    </div>
  );
};
