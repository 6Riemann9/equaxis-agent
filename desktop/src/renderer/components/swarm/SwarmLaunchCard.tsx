import React from "react";
import { ArrowLeft, LayoutGrid } from "lucide-react";
import type { DesktopSessionInfo, ToolExecutionCard } from "@shared/protocol";
import { useT, type Locale } from "../../lib/i18n";
import {
  doesSwarmBelongToSession,
  resolveSessionActiveSwarm,
  resolveSwarmCwd,
  type ParsedSwarmWorkerSession
} from "../../lib/swarm-sessions";
import { useDesktopStore } from "../../store/useDesktopStore";
import { PixelBeeAvatar } from "./PixelBeeAvatar";

const SWARM_TOOL_NAMES = new Set(["swarm", "post_message", "read_board", "swarm_wait"]);

/** 判断工具名是否属于 Swarm 多智能体协作原语 */
export function isSwarmToolName(toolName: string): boolean {
  const clean = (toolName || "").trim().toLowerCase();
  return SWARM_TOOL_NAMES.has(clean) || clean.startsWith("swarm_");
}

/** 从工具调用摘要或输出中提取关联的 `swarmId`，缺省回退 `"default"` */
export function extractSwarmIdFromTools(
  tools: readonly Pick<ToolExecutionCard, "name" | "argsSummary" | "output">[] | undefined
): string {
  if (!tools) return "default";
  for (const t of tools) {
    if (!isSwarmToolName(t.name)) continue;
    for (const src of [t.argsSummary, t.output]) {
      if (!src) continue;
      const m = /"swarmId"\s*:\s*"([^"]+)"|swarmId[:=]\s*([a-zA-Z0-9_-]+)/.exec(src);
      const id = (m?.[1] || m?.[2] || "").trim();
      if (id) return id;
    }
  }
  return "default";
}

function openSwarmOverviewPane(swarmId: string): void {
  const st = useDesktopStore.getState();
  st.setTopMode("code");
  st.setActiveSwarmId(swarmId || null);
  st.openPane("swarm");
  void st.loadSwarmOverview(swarmId, resolveSwarmCwd(st, swarmId));
}

function resolveLaunchLocale(locale?: Locale, legacyIsZh?: boolean): Locale | undefined {
  if (locale) return locale;
  if (legacyIsZh === true) return "zh";
  if (legacyIsZh === false) return "en";
  return undefined;
}

/** 嵌在 Swarm 工具卡片右侧的紧凑「打开 Swarm」胶囊按钮 */
export const SwarmToolOpenPill: React.FC<{
  tool: Pick<ToolExecutionCard, "name" | "argsSummary" | "output">;
  locale?: Locale;
} & Partial<{ isZh: boolean }>> = ({ tool, isZh, locale }) => {
  const t = useT(resolveLaunchLocale(locale, isZh));
  const swarmId = extractSwarmIdFromTools([tool]);
  return (
    <button
      type="button"
      data-testid="tool-open-swarm-btn"
      onClick={(e) => {
        e.stopPropagation();
        openSwarmOverviewPane(swarmId);
      }}
      title={t("ccs.swarm.openTitle")}
      className="inline-flex items-center gap-1 rounded-md border border-[var(--accent-primary)]/35 bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--accent-primary)] transition-colors hover:bg-[var(--accent-primary)]/20"
    >
      <PixelBeeAvatar name="coordinator" size={13} />
      <span>{t("ccs.swarm.openPill")}</span>
    </button>
  );
};

/** 嵌在调用过 Swarm 的助手消息底部的直达卡片（展示彩色像素小蜜蜂团队 + 一键打开 Swarm UI） */
export const SwarmMessageActionBanner: React.FC<{
  tools: readonly ToolExecutionCard[];
  locale?: Locale;
} & Partial<{ isZh: boolean }>> = ({ tools, isZh, locale }) => {
  const t = useT(resolveLaunchLocale(locale, isZh));
  const swarmsById = useDesktopStore((s) => s.swarmsById);
  const activeSwarmId = useDesktopStore((s) => s.activeSwarmId);
  const activeSessionId = useDesktopStore((s) => s.activeSessionId);
  const sessions = useDesktopStore((s) => s.sessions);
  const swarmId = extractSwarmIdFromTools(tools);
  const directMatch = swarmsById[swarmId] ?? null;
  const directBelongs = Boolean(
    directMatch &&
      (!activeSessionId ||
        doesSwarmBelongToSession(directMatch, activeSessionId) ||
        (!directMatch.sessionId && swarmId !== "default"))
  );
  const overview =
    (directBelongs ? directMatch : null) ??
    resolveSessionActiveSwarm({
      swarmsById,
      activeSwarmId,
      activeSessionId,
      sessions
    });
  const liveWorkers = (overview?.workers ?? []).filter((w) => w.state !== "killed");
  const activeCount = liveWorkers.filter((w) => w.state === "working" || w.state === "waiting").length;

  return (
    <div
      data-testid="chat-swarm-launch-card"
      className="mt-3 flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-[var(--accent-primary)]/30 bg-[var(--bg-surface)]/90 px-3 py-2 text-[12px]"
    >
      <div className="flex min-w-0 items-center gap-2.5">
        <div className="flex shrink-0 items-center -space-x-1.5">
          <PixelBeeAvatar name="coordinator" state="active" size={22} />
          {liveWorkers.slice(0, 4).map((w) => (
            <PixelBeeAvatar key={w.name} name={w.name} state={w.state} size={20} />
          ))}
        </div>
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
            <span className="truncate">
              {overview?.title || t("ccs.swarm.cardTitle")}
            </span>
            {liveWorkers.length > 0 && (
              <span className="rounded-full bg-[var(--accent-soft)] px-1.5 py-0.2 font-mono text-[10px] text-[var(--accent-primary)]">
                {activeCount}/{liveWorkers.length}
              </span>
            )}
          </div>
          <div className="truncate text-[11px] text-[var(--text-muted)]">
            {t("ccs.swarm.cardDesc")}
          </div>
        </div>
      </div>

      <button
        type="button"
        data-testid="chat-open-swarm-ui-btn"
        onClick={() => openSwarmOverviewPane(overview?.swarmId || swarmId)}
        className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-2.5 text-[11.5px] font-medium text-[var(--accent-ink)] transition-opacity hover:opacity-90 active:scale-[0.97]"
      >
        <LayoutGrid className="h-3.5 w-3.5" />
        <span>{t("ccs.swarm.openUi")}</span>
      </button>
    </div>
  );
};

/** 正在查看 Swarm Worker 内部子对话时的顶部防迷路条，支持一键返回主对话或展开 Swarm UI */
export const SwarmWorkerSessionBanner: React.FC<{
  parsed: ParsedSwarmWorkerSession;
  returnTarget: DesktopSessionInfo | null;
  locale?: Locale;
  onReturnMain: (session: DesktopSessionInfo) => void;
} & Partial<{ isZh: boolean }>> = ({ parsed, returnTarget, isZh, locale, onReturnMain }) => {
  const t = useT(resolveLaunchLocale(locale, isZh));
  return (
    <div
      data-testid="swarm-worker-session-banner"
      className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)]/75 px-3.5 py-1.5 text-[11.5px]"
    >
      <div className="flex min-w-0 items-center gap-2">
        <PixelBeeAvatar name={parsed.workerName} state="active" size={20} framed />
        <span className="truncate font-medium text-[var(--text-primary)]">
          {t("ccs.swarm.viewingWorker")}
        </span>
        <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.2 font-mono text-[10.5px] font-semibold text-[var(--accent-primary)]">
          @{parsed.workerName}
        </span>
        <span className="hidden rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.2 font-mono text-[10px] text-[var(--text-muted)] sm:inline">
          {parsed.swarmId}
        </span>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          data-testid="swarm-worker-open-ui-btn"
          onClick={() => openSwarmOverviewPane(parsed.swarmId)}
          className="inline-flex h-6.5 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px] font-medium text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
        >
          <LayoutGrid className="h-3 w-3 text-[var(--accent-primary)]" />
          <span>{t("ccs.swarm.workerOpenUi")}</span>
        </button>

        {returnTarget && (
          <button
            type="button"
            data-testid="swarm-worker-return-main-btn"
            onClick={() => onReturnMain(returnTarget)}
            className="inline-flex h-6.5 items-center gap-1 rounded-md bg-[var(--accent-primary)] px-2 text-[11px] font-medium text-[var(--accent-ink)] hover:opacity-90"
          >
            <ArrowLeft className="h-3 w-3" />
            <span>{t("ccs.swarm.backToMain")}</span>
          </button>
        )}
      </div>
    </div>
  );
};
