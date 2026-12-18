/**
 * 外部 IDE 快捷打开按钮（支持左键一键直开 + 鼠标悬停即出已安装 IDE 列表直接点选）。
 * 选中任意 IDE 打开后自动记住作为下次左键直开的默认项，无需额外配置“首选 IDE”。
 */

import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, Code2, ExternalLink } from "lucide-react";
import type { ExternalIdeId } from "@shared/protocol";
import { clampFloatingPosition } from "../../lib/chat-interactions";
import {
  canOpenInExternalIde,
  openTargetInExternalIde,
  useExternalIdes
} from "../../lib/external-ide";
import { useT, type Locale } from "../../lib/i18n";

export interface ExternalIdeOpenButtonProps {
  locale: Locale;
  targetPath: string;
  getLine?: () => number | undefined;
  getColumn?: () => number | undefined;
  variant?: "pill" | "icon";
  testId?: string;
  ariaLabel?: string;
  className?: string;
  onOpened?: () => void;
}

const HOVER_OPEN_DELAY_MS = 100;
const HOVER_CLOSE_DELAY_MS = 170;

export const ExternalIdeOpenButton: React.FC<ExternalIdeOpenButtonProps> = ({
  locale,
  targetPath,
  getLine,
  getColumn,
  variant = "pill",
  testId,
  ariaLabel,
  className,
  onOpened
}) => {
  const t = useT(locale);
  const supported = canOpenInExternalIde();
  const { availableIdes, activeIde, setPreferredIde, refresh } = useExternalIdes(supported);

  const [open, setOpen] = useState(false);
  const [menuPos, setMenuPos] = useState<{ left: number; top: number } | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);

  const clearTimers = () => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  useEffect(() => () => clearTimers(), []);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open]);

  if (!supported || !targetPath) return null;

  const computePos = () => {
    const rect = btnRef.current?.getBoundingClientRect();
    if (!rect || typeof window === "undefined") return;
    const width = 188;
    const estHeight = Math.max(68, Math.min(280, availableIdes.length * 30 + 36));
    const pos = clampFloatingPosition(
      { x: rect.left, y: rect.bottom + 4 },
      { width, height: estHeight },
      { width: window.innerWidth, height: window.innerHeight }
    );
    setMenuPos(pos);
  };

  const scheduleOpen = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    if (open) return;
    openTimerRef.current = window.setTimeout(() => {
      openTimerRef.current = null;
      void refresh(false);
      computePos();
      setOpen(true);
    }, HOVER_OPEN_DELAY_MS);
  };

  const scheduleClose = () => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
    }
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setOpen(false);
    }, HOVER_CLOSE_DELAY_MS);
  };

  const launchWith = (ideId?: ExternalIdeId) => {
    clearTimers();
    setOpen(false);
    if (ideId) {
      void setPreferredIde(ideId);
    }
    void openTargetInExternalIde({
      path: targetPath,
      line: getLine?.(),
      column: getColumn?.(),
      ideId
    });
    onOpened?.();
  };

  const label = activeIde ? activeIde.label : t("ccs.files.openInIde");
  const resolvedAriaLabel =
    ariaLabel ||
    (activeIde
      ? t("ccs.files.openInIdeNamed", { ide: activeIde.label })
      : t("a11y.openInExternalIde"));

  const popoverNode =
    open && menuPos ? (
      <div
        role="menu"
        tabIndex={-1}
        data-testid={testId ? `${testId}-menu` : "external-ide-hover-menu"}
        aria-label={t("ccs.files.externalIdeChoose")}
        onMouseEnter={scheduleOpen}
        onMouseLeave={scheduleClose}
        style={{
          position: "fixed",
          left: `${menuPos.left}px`,
          top: `${menuPos.top}px`,
          boxShadow: "var(--shadow-popover)"
        }}
        className="z-[70] w-[188px] rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-1 text-[var(--text-primary)]"
      >
        <div className="px-2 pt-1 pb-1 text-[10px] font-medium text-[var(--text-muted)]">
          {t("ccs.files.externalIdeChoose")}
        </div>
        {availableIdes.length > 0 ? (
          availableIdes.map((ide) => {
            const isCurrent = activeIde?.id === ide.id;
            return (
              <button
                key={ide.id}
                type="button"
                role="menuitem"
                data-testid={`external-ide-option-${ide.id}`}
                onClick={(e) => {
                  e.stopPropagation();
                  launchWith(ide.id);
                }}
                className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <Code2 className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
                  <span className="truncate">{ide.label}</span>
                </span>
                {isCurrent && <Check className="h-3 w-3 shrink-0 text-[var(--accent-primary)]" />}
              </button>
            );
          })
        ) : (
          <div className="px-2 py-1.5 text-[11px] text-[var(--text-muted)]">
            {t("ccs.files.externalIdeNone")}
          </div>
        )}
      </div>
    ) : null;

  return (
    <>
      {variant === "icon" ? (
        <button
          ref={btnRef}
          type="button"
          data-testid={testId}
          aria-label={resolvedAriaLabel}
          aria-haspopup="menu"
          aria-expanded={open}
          onMouseEnter={scheduleOpen}
          onMouseLeave={scheduleClose}
          onClick={(e) => {
            e.stopPropagation();
            launchWith(activeIde?.id);
          }}
          className={
            className ||
            "rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--accent-primary)]"
          }
        >
          <ExternalLink className="h-3 w-3" />
        </button>
      ) : (
        <button
          ref={btnRef}
          type="button"
          data-testid={testId}
          aria-label={resolvedAriaLabel}
          aria-haspopup="menu"
          aria-expanded={open}
          onMouseEnter={scheduleOpen}
          onMouseLeave={scheduleClose}
          onClick={() => launchWith(activeIde?.id)}
          className={
            className ||
            "inline-flex h-6 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[10.5px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          }
        >
          <ExternalLink className="h-3 w-3 text-[var(--accent-primary)]" />
          <span>{label}</span>
          <ChevronDown className="h-2.5 w-2.5 text-[var(--text-muted)]" />
        </button>
      )}
      {popoverNode &&
        (typeof document !== "undefined" && document.body
          ? createPortal(popoverNode, document.body)
          : popoverNode)}
    </>
  );
};
