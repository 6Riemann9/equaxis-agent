import React, { useMemo, useState } from "react";
import { estimateSessionContextUsage } from "../../lib/composer-attachments";
import { useDesktopStore } from "../../store/useDesktopStore";

function formatCompactCount(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 10_000) return `${Math.round(value / 1_000)}k`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(value);
}

export const ContextMiniContent: React.FC<{
  isZh: boolean;
  onRestore: () => void;
}> = ({ isZh, onRestore }) => {
  const activeSessionId = useDesktopStore((s) => s.activeSessionId);
  const messagesBySession = useDesktopStore((s) => s.messagesBySession);
  const activeModel = useDesktopStore((s) => s.activeModel);
  const models = useDesktopStore((s) => s.models);
  const settings = useDesktopStore((s) => s.settings);
  const gitDiff = useDesktopStore((s) => s.gitDiff);
  const gitStatus = useDesktopStore((s) => s.gitStatus);
  const approvals = useDesktopStore((s) => s.approvals);
  const permissionMode = useDesktopStore((s) => s.permissionMode);
  const harnessSnapshot = useDesktopStore((s) => s.harnessSnapshot);
  const memoryStats = useDesktopStore((s) => s.memoryStats);
  const compactSession = useDesktopStore((s) => s.compactSession);
  const [compacting, setCompacting] = useState(false);

  const messages = useMemo(
    () => (activeSessionId ? messagesBySession[activeSessionId] ?? [] : []),
    [activeSessionId, messagesBySession]
  );

  const activeModelDescriptor = useMemo(() => {
    if (!activeModel) return models[0] ?? null;
    return (
      models.find((m) => m.provider === activeModel.provider && m.id === activeModel.id) ?? null
    );
  }, [activeModel, models]);

  const contextUsage = useMemo(
    () =>
      estimateSessionContextUsage({
        messages,
        globalInstructions: settings.profile.globalInstructions,
        coworkInstructions: settings.cowork.globalInstructions,
        contextWindow: activeModelDescriptor?.contextWindow
      }),
    [
      messages,
      settings.profile.globalInstructions,
      settings.cowork.globalInstructions,
      activeModelDescriptor?.contextWindow
    ]
  );

  const barColorClass =
    contextUsage.percent >= 85
      ? "bg-[var(--status-danger)]"
      : contextUsage.percent >= 65
        ? "bg-[var(--status-warn)]"
        : "bg-[var(--status-ok)]";

  const prefixRatio = harnessSnapshot?.observability?.prefixAvgRatio;
  const costUsd = harnessSnapshot?.runtime?.costUsd;
  const changedCount = gitDiff?.files?.length ?? gitStatus?.files?.length ?? 0;

  return (
    <div className="flex min-h-0 flex-1 flex-col justify-between p-2.5 text-[11px]">
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[10.5px] font-medium text-[var(--text-secondary)]">
            {isZh ? "上下文预算" : "Context budget"}
          </span>
          <div className="flex items-center gap-1.5">
            <span className="font-mono text-[10px] tabular-nums text-[var(--text-primary)]">
              {formatCompactCount(contextUsage.usedTokens)} /{" "}
              {formatCompactCount(contextUsage.contextWindow)} ({contextUsage.percent}%)
            </span>
            <button
              type="button"
              disabled={compacting || messages.length === 0}
              onClick={async () => {
                setCompacting(true);
                try {
                  await compactSession();
                } finally {
                  setCompacting(false);
                }
              }}
              className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[9.5px] font-medium text-[var(--accent-primary)] transition-colors hover:border-[var(--border-strong)] disabled:opacity-40"
            >
              {compacting ? "..." : isZh ? "压缩" : "Compact"}
            </button>
          </div>
        </div>

        <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-hover)]">
          <div
            className={`h-full rounded-full transition-[width] duration-200 ${barColorClass}`}
            style={{ width: `${Math.min(100, Math.max(2, contextUsage.percent))}%` }}
          />
        </div>

        <div className="grid grid-cols-2 gap-1.5 pt-0.5 text-[10px]">
          {[
            {
              label: prefixRatio != null ? "KV 缓存" : typeof costUsd === "number" ? (isZh ? "费用" : "Cost") : (isZh ? "消息" : "Msgs"),
              value: prefixRatio != null ? `${Math.round(prefixRatio * 100)}%` : typeof costUsd === "number" ? `$${costUsd.toFixed(3)}` : messages.length,
              warn: false
            },
            {
              label: approvals.length > 0 ? (isZh ? "待审批" : "Pending") : (isZh ? "策略" : "Policy"),
              value: approvals.length > 0 ? approvals.length : permissionMode,
              warn: approvals.length > 0
            },
            { label: isZh ? "改动" : "Changed", value: `${changedCount}${isZh ? " 项" : ""}`, warn: false },
            { label: isZh ? "记忆" : "Memory", value: memoryStats?.ok ? memoryStats.totalMemories : 0, warn: false }
          ].map((stat) => (
            <div key={stat.label} className="flex items-center justify-between rounded-md bg-[var(--bg-surface)]/80 px-2 py-1">
              <span className="text-[var(--text-muted)]">{stat.label}</span>
              <span className={`font-mono font-medium tabular-nums ${stat.warn ? "text-[var(--status-warn)]" : "text-[var(--text-primary)]"}`}>
                {stat.value}
              </span>
            </div>
          ))}
        </div>
      </div>

      <div className="flex shrink-0 items-center justify-between border-t border-[var(--border-subtle)]/60 pt-1 text-[10px] text-[var(--text-muted)]">
        <span className="truncate font-mono">
          {harnessSnapshot?.reliabilityMode ?? "enforce"} ·{" "}
          {activeModel?.id || (isZh ? "默认模型" : "Default")}
        </span>
        <button
          type="button"
          onClick={onRestore}
          className="shrink-0 font-medium text-[var(--accent-primary)] hover:underline"
        >
          {isZh ? "详情" : "Inspect"}
        </button>
      </div>
    </div>
  );
};
