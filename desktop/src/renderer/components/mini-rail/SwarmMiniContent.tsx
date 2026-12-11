import React from "react";
import { useT, type Locale } from "../../lib/i18n";
import { useDesktopStore } from "../../store/useDesktopStore";

/**
 * 悬浮 Swarm 小窗卡片内容，展示前 6 个 worker 状态并提供恢复主面板入口
 */
export const SwarmMiniContent: React.FC<{
  locale: Locale;
  onRestore: () => void;
}> = ({ locale, onRestore }) => {
  const t = useT(locale);
  const swarmsById = useDesktopStore((s) => s.swarmsById);
  const activeSwarmId = useDesktopStore((s) => s.activeSwarmId);
  const activeSessionId = useDesktopStore((s) => s.activeSessionId);
  const swarmList = Object.values(swarmsById).sort((a, b) =>
    (b.updatedAt || "").localeCompare(a.updatedAt || "")
  );
  const swarm =
    (activeSwarmId ? swarmsById[activeSwarmId] : null) ??
    (activeSessionId ? swarmList.find((s) => s.sessionId === activeSessionId) ?? null : null) ??
    swarmList.find((s) => s.workers.some((w) => w.state !== "killed")) ??
    swarmList[0] ??
    null;
  const activeWorkers = swarm ? swarm.workers.filter((w) => w.state !== "killed") : [];

  return (
    <div className="flex min-h-0 flex-1 flex-col justify-between p-2.5 text-[11px]">
      <div className="min-h-0 flex-1 space-y-1 overflow-y-auto">
        {activeWorkers.length === 0 ? (
          <div className="py-4 text-center text-[var(--text-muted)]">
            {t("ccs.mini.noSwarm")}
          </div>
        ) : (
          activeWorkers.slice(0, 6).map((w) => (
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
        {t("ccs.mini.openSwarm")}
      </button>
    </div>
  );
};
