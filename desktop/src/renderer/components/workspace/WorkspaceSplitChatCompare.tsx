import React from "react";
import type { TranslatorFn } from "../../lib/i18n";
import type { ResizeDragState } from "../../lib/pane-drop-target";
import { resizeHandle } from "../../lib/resize-handle";
import { ChatThreadPaneSlot } from "../chat/ChatThreadEmptyPane";

interface WorkspaceSplitChatCompareProps {
  splitSessionId: string;
  splitCompareRatio: number;
  splitCompareSide: "left" | "right" | "top" | "bottom";
  resizeDrag: ResizeDragState | null;
  t: TranslatorFn;
  onSetSplitCompareRatio: (ratio: number) => void;
  onStartResizeDrag: (state: ResizeDragState) => void;
  onCloseSplit: () => void;
}

export const WorkspaceSplitChatCompare: React.FC<WorkspaceSplitChatCompareProps> = ({
  splitSessionId,
  splitCompareRatio,
  splitCompareSide,
  resizeDrag,
  t,
  onSetSplitCompareRatio,
  onStartResizeDrag,
  onCloseSplit
}) => {
  const isVerticalSplit = splitCompareSide === "top" || splitCompareSide === "bottom";
  const compareFirst = splitCompareSide === "left" || splitCompareSide === "top";
  const activePaneNode = <ChatThreadPaneSlot findScopeId="code-primary" isPrimaryFindPane />;
  const comparePaneNode = (
    <ChatThreadPaneSlot
      sessionId={splitSessionId}
      isSplitCompare
      findScopeId={`code-split:${splitSessionId}`}
      isPrimaryFindPane={false}
      onCloseSplit={onCloseSplit}
    />
  );
  const firstPaneNode = compareFirst ? comparePaneNode : activePaneNode;
  const secondPaneNode = compareFirst ? activePaneNode : comparePaneNode;

  return (
    <div
      className={`relative flex h-full min-h-0 min-w-0 flex-1 overflow-hidden ${
        isVerticalSplit ? "flex-col" : "flex-row"
      }`}
    >
      <div
        id="workspace-compare-primary"
        style={{
          flex: `${splitCompareRatio} 1 0%`,
          minWidth: 0,
          minHeight: 0
        }}
        className="flex min-h-0 min-w-0 overflow-hidden"
      >
        {firstPaneNode}
      </div>

      {/* 可自由拖拽调节对比分屏尺寸的分隔条 */}
      <div
        {...resizeHandle(
          isVerticalSplit ? "horizontal" : "vertical",
          t("vm.workspace.resizePanels"),
          splitCompareRatio * 100,
          (n) => onSetSplitCompareRatio(n / 100),
          {
            min: 20,
            max: 80,
            onDragStart: (e, parentEl) => {
              onStartResizeDrag({
                kind: "compare",
                splitId: "split-compare",
                direction: isVerticalSplit ? "vertical" : "horizontal",
                containerEl: parentEl,
                currentRatio: splitCompareRatio,
                startClientX: e.clientX,
                startClientY: e.clientY,
                active: false
              });
            }
          }
        )}
        aria-controls="workspace-compare-primary"
        title={t("vm.workspace.splitCompareResizeTitle")}
        className={`group relative z-10 shrink-0 touch-none bg-[var(--border-subtle)] select-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${
          isVerticalSplit ? "h-[1px] cursor-row-resize" : "w-[1px] cursor-col-resize"
        }`}
      >
        <div
          className={`absolute flex items-center justify-center ${
            isVerticalSplit
              ? "inset-x-0 -top-[5px] -bottom-[5px]"
              : "inset-y-0 -left-[5px] -right-[5px]"
          }`}
        >
          <div
            className={`transition-colors ${
              isVerticalSplit
                ? resizeDrag?.active && resizeDrag.splitId === "split-compare"
                  ? "h-[2px] w-full bg-[var(--accent-primary)]"
                  : "h-0 w-full bg-[var(--accent-primary)]/75 group-hover:h-[2px]"
                : resizeDrag?.active && resizeDrag.splitId === "split-compare"
                  ? "h-full w-[2px] bg-[var(--accent-primary)]"
                  : "h-full w-0 bg-[var(--accent-primary)]/75 group-hover:w-[2px]"
            }`}
          />
        </div>
        {resizeDrag?.active && resizeDrag.splitId === "split-compare" && (
          <div
            style={{ boxShadow: "var(--shadow-popover)" }}
            className="pointer-events-none absolute top-1/2 left-1/2 z-50 -translate-x-1/2 -translate-y-1/2 whitespace-nowrap rounded-md border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-0.5 font-mono text-[10.5px] font-medium text-[var(--accent-primary)]"
          >
            {Math.round(resizeDrag.currentRatio * 100)}% / {100 - Math.round(resizeDrag.currentRatio * 100)}%
          </div>
        )}
      </div>

      <div
        style={{
          flex: `${1 - splitCompareRatio} 1 0%`,
          minWidth: 0,
          minHeight: 0
        }}
        className="flex min-h-0 min-w-0 overflow-hidden"
      >
        {secondPaneNode}
      </div>
    </div>
  );
};
