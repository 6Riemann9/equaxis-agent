import React from "react";
import { CheckCircle2, Circle, Layers, RefreshCw, Users } from "lucide-react";
import type { SwarmPlanDoc, SwarmPlanThreadStatus } from "@shared/protocol";
import type { Locale } from "../../lib/i18n";

function getThreadBadgeCls(status?: SwarmPlanThreadStatus): string {
  switch (status) {
    case "completed":
      return "border-[var(--status-ok)]/40 bg-[var(--status-ok-soft)] text-[var(--status-ok)]";
    case "in_progress":
      return "border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] text-[var(--accent-primary)]";
    case "blocked":
      return "border-[var(--status-warn)]/40 bg-[var(--status-warn-soft)] text-[var(--status-warn)]";
    default:
      return "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-muted)]";
  }
}

/** Swarm 空态引导视图 */
export const SwarmEmptyState: React.FC<{
  locale: Locale;
  loading: boolean;
  onRefresh: () => void;
}> = ({ locale, loading, onRefresh }) => {
  const isZh = locale === "zh";
  return (
    <div
      data-testid="swarm-overview-pane"
      className="flex h-full flex-col items-center justify-center bg-[var(--bg-canvas)] p-6 text-center"
    >
      <div
        data-testid="swarm-empty-state"
        className="max-w-md rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 p-6"
      >
        <div className="mx-auto mb-3 flex h-10 w-10 items-center justify-center rounded-xl border border-[var(--accent-primary)]/30 bg-[var(--accent-soft)] text-[var(--accent-primary)]">
          <Users className="h-5 w-5" />
        </div>
        <h3 className="text-[14px] font-semibold text-[var(--text-primary)]">
          {isZh ? "暂无活跃 Swarm 编排任务" : "No active Swarm orchestration"}
        </h3>
        <p className="mt-1.5 text-[12px] leading-relaxed text-[var(--text-secondary)]">
          {isZh
            ? "当 Agent 通过 swarm 工具派发命名 Worker、共享消息板或隔离 Worktree 协同作业时，此处将实时呈现角色状态、模型热切换、消息流与安全合入控制台。"
            : "When the agent spawns named Swarm workers, shared board threads, and isolated worktrees, live state, model hot-switching, board feed, and safe merge controls will appear here."}
        </p>
        <button
          type="button"
          data-testid="swarm-refresh-btn"
          disabled={loading}
          onClick={onRefresh}
          className="mt-4 inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          <span>{isZh ? "刷新 Swarm 状态" : "Refresh Swarm"}</span>
        </button>
      </div>
    </div>
  );
};

/** Swarm 协作目标与计划线程卡片区 */
export const SwarmPlanSection: React.FC<{
  plan: SwarmPlanDoc | null | undefined;
  locale: Locale;
}> = ({ plan, locale }) => {
  const isZh = locale === "zh";
  const threads = plan?.threads ?? [];
  if (!plan?.objective && threads.length === 0) return null;

  return (
    <section
      data-testid="swarm-plan-section"
      className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/75 p-3"
    >
      <div className="flex items-center gap-1.5 text-[11.5px] font-semibold text-[var(--text-primary)]">
        <Layers className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
        <span>{isZh ? "协作目标与任务分组" : "Objective & Plan Threads"}</span>
      </div>
      {plan?.objective && (
        <p className="mt-1 text-[12px] leading-relaxed text-[var(--text-secondary)]">{plan.objective}</p>
      )}
      {threads.length > 0 && (
        <div className="mt-2 grid grid-cols-1 gap-1.5 @md:grid-cols-2">
          {threads.map((th) => (
            <div
              key={th.id}
              className="flex items-start justify-between gap-2 rounded-lg border border-[var(--border-subtle)]/80 bg-[var(--bg-canvas)]/70 px-2.5 py-1.5 text-[11.5px]"
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  {th.status === "completed" ? (
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--status-ok)]" />
                  ) : (
                    <Circle className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
                  )}
                  <span className="truncate font-medium text-[var(--text-primary)]">{th.title}</span>
                </div>
                {th.summary && (
                  <p className="mt-0.5 line-clamp-1 text-[10.5px] text-[var(--text-muted)]">{th.summary}</p>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {th.owner && (
                  <span className="rounded bg-[var(--bg-surface)] px-1.5 py-0.2 font-mono text-[10px] text-[var(--text-secondary)]">
                    @{th.owner}
                  </span>
                )}
                {th.status && (
                  <span className={`rounded border px-1.5 py-0.2 font-mono text-[9.5px] ${getThreadBadgeCls(th.status)}`}>
                    {th.status}
                  </span>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
};
