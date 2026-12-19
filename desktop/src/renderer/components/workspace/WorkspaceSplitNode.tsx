import React from "react";
import type { WorkspacePaneId } from "@shared/protocol";
import type { TranslatorFn } from "../../lib/i18n";
import type { ResizeDragState } from "../../lib/pane-drop-target";
import { resizeHandle } from "../../lib/resize-handle";
import {
  clampSplitRatioForSize,
  computeSplitAriaBounds,
  minAxisPxForSubtree,
  type SplitLayoutNode
} from "../../lib/split-layout";

interface WorkspaceSplitNodeProps {
  node: SplitLayoutNode;
  availW: number;
  availH: number;
  resizeDrag: ResizeDragState | null;
  t: TranslatorFn;
  onSetSplitRatio: (splitId: string, ratio: number, commit?: boolean) => void;
  onDismissDockMenu: () => void;
  onStartResizeDrag: (state: ResizeDragState) => void;
  renderLeafPane: (rawPaneId: WorkspacePaneId) => React.ReactNode;
}

export const WorkspaceSplitNode: React.FC<WorkspaceSplitNodeProps> = ({
  node,
  availW,
  availH,
  resizeDrag,
  t,
  onSetSplitRatio,
  onDismissDockMenu,
  onStartResizeDrag,
  renderLeafPane
}) => {
  if (node.type === "leaf") {
    return <>{renderLeafPane(node.pane)}</>;
  }

  const isHorizontal = node.direction === "horizontal";
  const isActivelyResizing = Boolean(
    resizeDrag?.active && resizeDrag.kind === "tree" && resizeDrag.splitId === node.id
  );
  const leftPct = Math.round((isActivelyResizing && resizeDrag ? resizeDrag.currentRatio : node.ratio) * 100);
  const minFirstPx = minAxisPxForSubtree(node.first, node.direction);
  const minSecondPx = minAxisPxForSubtree(node.second, node.direction);
  const axisPx = isHorizontal ? availW : availH;
  const availAfterGap = Math.max(0, axisPx - 6);
  const firstChildAxis = availAfterGap * node.ratio;
  const secondChildAxis = availAfterGap - firstChildAxis;
  const minRatio = availAfterGap > 0 ? clampSplitRatioForSize(0.01, axisPx, minFirstPx, minSecondPx) : 0.12;
  const maxRatio = availAfterGap > 0 ? clampSplitRatioForSize(0.99, axisPx, minFirstPx, minSecondPx) : 0.88;
  const ariaBounds = computeSplitAriaBounds(minRatio, maxRatio);

  return (
    <div
      key={node.id}
      data-split-id={node.id}
      data-split-direction={node.direction}
      className={`relative flex h-full w-full min-h-0 min-w-0 overflow-hidden ${
        isHorizontal ? "flex-row" : "flex-col"
      }`}
    >
      <div
        id={`workspace-primary-${node.id}`}
        style={{
          flex: `${node.ratio} 1 0%`,
          minWidth: 0,
          minHeight: 0
        }}
        className={`flex min-h-0 min-w-0 overflow-hidden ${
          isActivelyResizing ? "" : "transition-[flex-grow] duration-[240ms] ease-[var(--ease-out-quint)]"
        }`}
      >
        <WorkspaceSplitNode
          node={node.first}
          availW={isHorizontal ? firstChildAxis : availW}
          availH={isHorizontal ? availH : firstChildAxis}
          resizeDrag={resizeDrag}
          t={t}
          onSetSplitRatio={onSetSplitRatio}
          onDismissDockMenu={onDismissDockMenu}
          onStartResizeDrag={onStartResizeDrag}
          renderLeafPane={renderLeafPane}
        />
      </div>

      {/* 卡片间隐形 11px 拖拽热区与柔和 6px 间距，悬停/拖拽高亮强调线，双击归中 50/50 */}
      <div
        {...resizeHandle(
          isHorizontal ? "vertical" : "horizontal",
          t("vm.workspace.resizePanels"),
          leftPct,
          (n) =>
            onSetSplitRatio(
              node.id,
              clampSplitRatioForSize(n / 100, axisPx, minFirstPx, minSecondPx),
              true
            ),
          {
            min: ariaBounds.min,
            max: ariaBounds.max,
            onDragStart: (e, parentEl) => {
              onDismissDockMenu();
              onStartResizeDrag({
                kind: "tree",
                splitId: node.id,
                direction: node.direction,
                containerEl: parentEl,
                currentRatio: node.ratio,
                startClientX: e.clientX,
                startClientY: e.clientY,
                active: false,
                minFirstPx,
                minSecondPx
              });
            }
          }
        )}
        aria-controls={`workspace-primary-${node.id}`}
        data-testid={`pane-splitter-${node.id}`}
        title={t("vm.workspace.splitterResizeTitle")}
        className={`group relative z-10 shrink-0 touch-none select-none bg-transparent focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${
          isHorizontal ? "w-1.5 cursor-col-resize" : "h-1.5 cursor-row-resize"
        }`}
      >
        <div
          className={`absolute flex items-center justify-center ${
            isHorizontal
              ? "inset-y-0 -left-[3px] -right-[3px]"
              : "inset-x-0 -top-[3px] -bottom-[3px]"
          }`}
        >
          <div
            className={`rounded-full transition-colors ${
              isHorizontal
                ? `h-full ${
                    isActivelyResizing
                      ? "w-[2px] bg-[var(--accent-primary)]"
                      : "w-0 bg-[var(--accent-primary)]/75 group-hover:w-[2px]"
                  }`
                : `w-full ${
                    isActivelyResizing
                      ? "h-[2px] bg-[var(--accent-primary)]"
                      : "h-0 bg-[var(--accent-primary)]/75 group-hover:h-[2px]"
                  }`
            }`}
          />
        </div>

        {isActivelyResizing && (
          <div
            style={{ boxShadow: "var(--shadow-popover)" }}
            className="pointer-events-none absolute top-1/2 left-1/2 z-50 -translate-x-1/2 -translate-y-1/2 whitespace-nowrap rounded-md border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-0.5 font-mono text-[10.5px] font-medium text-[var(--accent-primary)]"
          >
            {leftPct}% / {100 - leftPct}%
          </div>
        )}
      </div>

      <div
        style={{
          flex: `${1 - node.ratio} 1 0%`,
          minWidth: 0,
          minHeight: 0
        }}
        className={`flex min-h-0 min-w-0 overflow-hidden ${
          isActivelyResizing ? "" : "transition-[flex-grow] duration-[240ms] ease-[var(--ease-out-quint)]"
        }`}
      >
        <WorkspaceSplitNode
          node={node.second}
          availW={isHorizontal ? secondChildAxis : availW}
          availH={isHorizontal ? availH : secondChildAxis}
          resizeDrag={resizeDrag}
          t={t}
          onSetSplitRatio={onSetSplitRatio}
          onDismissDockMenu={onDismissDockMenu}
          onStartResizeDrag={onStartResizeDrag}
          renderLeafPane={renderLeafPane}
        />
      </div>
    </div>
  );
};
