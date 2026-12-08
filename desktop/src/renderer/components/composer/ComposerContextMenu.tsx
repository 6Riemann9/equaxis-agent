import React, { useState } from "react";
import { Layers, Minimize2 } from "lucide-react";
import {
  type SessionContextUsage,
  formatCompactTokens
} from "../../lib/composer-attachments";
import { useT, type Locale } from "../../lib/i18n";
import { useDesktopStore } from "../../store/useDesktopStore";

function resolveContextLocale(locale?: Locale, legacyIsZh?: boolean): Locale | undefined {
  if (locale) return locale;
  if (legacyIsZh === true) return "zh";
  if (legacyIsZh === false) return "en";
  return undefined;
}

/** 计算上下文环形指示器与进度条渲染指标 */
export function getContextRingMetrics(contextUsage: SessionContextUsage) {
  const ringRadius = 6.5;
  const ringCircumference = 2 * Math.PI * ringRadius;
  const visibleArcPercent = contextUsage.usedTokens > 0 ? Math.max(5, contextUsage.percent) : 0;
  const ringDashOffset = ringCircumference - (visibleArcPercent / 100) * ringCircumference;
  const ringColor =
    contextUsage.percent >= 90
      ? "var(--status-danger)"
      : contextUsage.percent >= 75
        ? "var(--status-warn)"
        : "var(--accent-primary)";
  return {
    ringRadius,
    ringCircumference,
    visibleArcPercent,
    ringDashOffset,
    ringColor
  };
}

/** 上下文窗口占用详情与压缩操作弹层 */
export const ComposerContextPopover: React.FC<{
  open: boolean;
  sessionId?: string;
  mode: "code" | "chat";
  contextUsage: SessionContextUsage;
  hasMessages: boolean;
  isRunning: boolean;
  onClose: () => void;
}> = ({ open, sessionId, mode, contextUsage, hasMessages, isRunning, onClose }) => {
  const locale = useDesktopStore((s) => s.locale);
  const compactSession = useDesktopStore((s) => s.compactSession);
  const openPane = useDesktopStore((s) => s.openPane);
  const t = useT(locale);
  const [compacting, setCompacting] = useState(false);

  if (!open) return null;

  const { visibleArcPercent, ringColor } = getContextRingMetrics(contextUsage);

  return (
    <div
      data-testid="composer-context-popover"
      className="eq-modal-enter absolute bottom-full right-0 z-50 mb-2 w-72 max-w-[calc(100vw-2rem)] rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-3 text-[12px] text-[var(--text-primary)]"
      style={{ boxShadow: "var(--shadow-popover)" }}
    >
      <div className="flex items-center justify-between">
        <span className="font-semibold">{t("ccs.composer.contextWindow")}</span>
        <span className="tabular-nums font-mono text-[11px] font-semibold text-[var(--text-secondary)]">
          {contextUsage.percent}%
        </span>
      </div>

      <div className="mt-1 tabular-nums font-mono text-[11.5px] text-[var(--text-secondary)]">
        {formatCompactTokens(contextUsage.usedTokens)} /{" "}
        {formatCompactTokens(contextUsage.contextWindow)} tokens
      </div>

      <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-chrome)]">
        <div
          className="h-full rounded-full transition-all"
          style={{
            width: `${Math.min(100, Math.max(visibleArcPercent, 2))}%`,
            backgroundColor: ringColor
          }}
        />
      </div>

      <div className="mt-2.5 space-y-1 border-t border-[var(--border-subtle)] pt-2 text-[11px] text-[var(--text-secondary)]">
        <div className="flex justify-between">
          <span>{t("ccs.composer.messagesAndTools")}</span>
          <span className="tabular-nums font-mono">
            {formatCompactTokens(contextUsage.messageTokens)}
          </span>
        </div>
        <div className="flex justify-between">
          <span>{t("ccs.composer.systemInstructions")}</span>
          <span className="tabular-nums font-mono">
            {formatCompactTokens(contextUsage.systemTokens)}
          </span>
        </div>
        <div className="flex justify-between">
          <span>{t("ccs.composer.draftAndAttachments")}</span>
          <span className="tabular-nums font-mono">
            {formatCompactTokens(contextUsage.draftTokens)}
          </span>
        </div>
      </div>

      <div className="mt-2.5 flex items-center gap-1.5 border-t border-[var(--border-subtle)] pt-2">
        <button
          type="button"
          disabled={!hasMessages || isRunning || compacting}
          onClick={async () => {
            setCompacting(true);
            try {
              await compactSession(sessionId);
            } finally {
              setCompacting(false);
              onClose();
            }
          }}
          className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--text-primary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-45"
        >
          <Minimize2 className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
          <span>
            {compacting ? t("ccs.composer.compacting") : t("ccs.composer.compactCmd")}
          </span>
        </button>

        {mode === "code" && (
          <button
            type="button"
            onClick={() => {
              onClose();
              openPane("inspector");
            }}
            title={t("ccs.composer.openInspectorTitle")}
            className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-2 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <Layers className="h-3.5 w-3.5" />
            <span>{t("ccs.composer.openContextBtn")}</span>
          </button>
        )}
      </div>
    </div>
  );
};

/** 底部栏上下文窗口占用环形按钮 */
export const ComposerContextRingButton: React.FC<{
  contextUsage: SessionContextUsage;
  locale?: Locale;
  onToggle: () => void;
} & Partial<{ isZh: boolean }>> = ({ contextUsage, locale, isZh, onToggle }) => {
  const t = useT(resolveContextLocale(locale, isZh));
  const { ringRadius, ringCircumference, visibleArcPercent, ringDashOffset, ringColor } =
    getContextRingMetrics(contextUsage);

  return (
    <button
      type="button"
      data-testid="composer-context-ring"
      onClick={onToggle}
      aria-label={t("ccs.composer.contextRingAria")}
      title={t("ccs.composer.contextRingTitle", {
        used: formatCompactTokens(contextUsage.usedTokens),
        total: formatCompactTokens(contextUsage.contextWindow),
        percent: contextUsage.percent
      })}
      className="flex h-6 w-6 items-center justify-center rounded-full transition-colors hover:bg-[var(--bg-hover)]"
    >
      <svg viewBox="0 0 18 18" className="h-[18px] w-[18px] -rotate-90">
        <circle
          cx="9"
          cy="9"
          r={ringRadius}
          fill="none"
          stroke="var(--border-strong)"
          strokeWidth="2"
        />
        {visibleArcPercent > 0 && (
          <circle
            cx="9"
            cy="9"
            r={ringRadius}
            fill="none"
            stroke={ringColor}
            strokeWidth="2"
            strokeLinecap="round"
            strokeDasharray={ringCircumference}
            strokeDashoffset={ringDashOffset}
          />
        )}
      </svg>
    </button>
  );
};
