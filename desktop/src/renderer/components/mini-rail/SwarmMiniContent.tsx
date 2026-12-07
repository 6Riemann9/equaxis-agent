import React from "react";
import { useDesktopStore } from "../../store/useDesktopStore";

/**
 * 悬浮 Swarm 小窗卡片内容，展示前 6 个 worker 状态并提供恢复主面板入口
 */
export const SwarmMiniContent: React.FC<{
  isZh: boolean;
  onRestore: () => void;
}> = ({ isZh, onRestore }) => {
  const swarmsById = useDesktopStore((s) => s.swarmsById);
  const activeSwarmId = useDesktopStore((s) => s.activeSwarmId);
  const swarm = (activeSwarmId ? swarmsById[activeSwarmId] : null) ?? Object.values(swarmsById)[0] ?? null;

  return (
    <div className="flex min-h-0 flex-1 flex-col justify-between p-2.5 text-[11px]">
      <div className="min-h-0 flex-1 space-y-1 overflow-y-auto">
        {!swarm ? (
          <div className="py-4 text-center text-[var(--text-muted)]">
            {isZh ? "暂无活跃 Swarm 编排" : "No active swarm"}
          </div>
        ) : (
          swarm.workers.slice(0, 6).map((w) => (
            <div
              key={w.name}
              className="flex items-center justify-between rounded-md bg-[var(--bg-surface)]/80 px-2 py-1"
            >
              <span className="truncate font-mono text-[10.5px] text-[var(--text-primary)]">@{w.name}</span>
              <span className="text-[9.5px] text-[var(--text-muted)]">{w.state}</span>
            </div>
          ))
        )}
      </div>
      <button
        type="button"
        onClick={onRestore}
        className="mt-1.5 shrink-0 self-end text-[10.5px] font-medium text-[var(--accent-primary)] hover:underline"
      >
        {isZh ? "展开 Swarm 面板" : "Open Swarm"}
      </button>
    </div>
  );
};
