import React, { useEffect, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import type { DesktopSessionInfo } from "@shared/protocol";
import { redactSessionPreview } from "@shared/session-naming";
import { useT, type Locale } from "../../lib/i18n";
import { parseSwarmWorkerSession } from "../../lib/swarm-sessions";
import { PixelBeeAvatar } from "../swarm/PixelBeeAvatar";

export interface SidebarSwarmBucketProps {
  groupKey: string;
  swarmItems: DesktopSessionInfo[];
  activeSessionId: string | null;
  isZh: boolean;
  autoExpand?: boolean;
  onSelectSession: (session: DesktopSessionInfo) => void;
}

/**
 * 侧边栏内嵌 Swarm Worker 子对话折叠收纳桶：
 * - 默认收起，避免 `You are "..." in Equaxis Swarm ...` 内部派生对话刷屏；
 * - 展开后以差异化像素小蜜蜂头像 + `@workerName` 展示，支持直接点入查看对话，
 *   并在选中某条子对话或触发搜索时自动展开保持定位。
 */
export const SidebarSwarmBucket: React.FC<SidebarSwarmBucketProps> = ({
  groupKey,
  swarmItems,
  activeSessionId,
  isZh,
  autoExpand = false,
  onSelectSession
}) => {
  let propLocale: Locale = "en";
  if (isZh) {
    propLocale = "zh";
  }
  const t = useT(propLocale);
  const hasActiveChild = swarmItems.some((s) => s.id === activeSessionId);
  const [expanded, setExpanded] = useState(() => Boolean(autoExpand || hasActiveChild));

  useEffect(() => {
    if (autoExpand || hasActiveChild) {
      setExpanded(true);
    }
  }, [autoExpand, hasActiveChild]);

  if (swarmItems.length === 0) return null;

  const runningCount = swarmItems.filter((s) => s.isRunning).length;

  return (
    <div
      data-testid={`sidebar-swarm-bucket-${groupKey}`}
      className="relative z-10 mt-0.5 rounded-md border border-[var(--border-subtle)]/55 bg-[var(--bg-canvas)]/45"
    >
      <button
        type="button"
        data-testid={`sidebar-swarm-bucket-toggle-${groupKey}`}
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        className={`flex h-6.5 w-full items-center justify-between gap-1.5 rounded-md px-2 text-left text-[11px] transition-colors ${
          hasActiveChild
            ? "font-medium text-[var(--accent-primary)]"
            : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        }`}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          {expanded ? (
            <ChevronDown className="h-3 w-3 shrink-0" />
          ) : (
            <ChevronRight className="h-3 w-3 shrink-0" />
          )}
          <PixelBeeAvatar name="coordinator" state={runningCount > 0 ? "active" : "waiting"} size={14} />
          <span className="truncate">
            {t("sx.sidebar.swarmSubChats")}
          </span>
        </span>

        <span className="flex shrink-0 items-center gap-1 font-mono text-[10px]">
          {runningCount > 0 && (
            <span className="inline-flex items-center gap-1 rounded-full bg-[var(--status-ok-soft)] px-1.5 py-0.5 text-[var(--status-ok)]">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--status-ok)]" />
              {runningCount}
            </span>
          )}
          <span className="rounded-full bg-[var(--bg-surface)] px-1.5 py-0.5 text-[var(--text-muted)]">
            {swarmItems.length}
          </span>
        </span>
      </button>

      {expanded && (
        <div
          data-testid={`sidebar-swarm-bucket-list-${groupKey}`}
          className="space-y-0.5 border-t border-[var(--border-subtle)]/50 px-1 py-1"
        >
          {swarmItems.map((item) => {
            const parsed = parseSwarmWorkerSession(item);
            const workerName = redactSessionPreview(parsed?.workerName || item.name) || item.id.slice(0, 10);
            const isActive = item.id === activeSessionId;
            return (
              <button
                key={item.id}
                type="button"
                data-testid={`sidebar-swarm-item-${item.id}`}
                onClick={() => onSelectSession(item)}
                title={redactSessionPreview(item.firstMessage) || workerName}
                className={`flex h-6.5 w-full items-center justify-between gap-1.5 rounded px-1.5 text-left text-[11px] transition-colors ${
                  isActive
                    ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                    : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                }`}
              >
                <span className="flex min-w-0 flex-1 items-center gap-1.5">
                  <PixelBeeAvatar
                    name={workerName}
                    state={item.isRunning ? "working" : "done"}
                    size={14}
                  />
                  <span className="truncate font-mono text-[11px]">@{workerName}</span>
                </span>
                <span className="flex shrink-0 items-center gap-1">
                  {item.isRunning && (
                    <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--status-ok)]" />
                  )}
                  {parsed?.swarmId && (
                    <span className="rounded bg-[var(--bg-elevated)] px-1 py-0.5 font-mono text-[9.5px] text-[var(--text-muted)]">
                      {parsed.swarmId}
                    </span>
                  )}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};
