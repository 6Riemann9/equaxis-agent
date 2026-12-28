/**
 * Codex 风格分体式「打开 ▾」按钮（左键一键直开 + 悬停/点击右侧箭头即出带品牌图标的应用列表）：
 * - 上半区：本机探测到的外部 IDE（VS Code / Cursor / Zed / Antigravity / Windsurf / Trae / WebStorm 等）；
 * - 中间区：系统默认应用（Default app）与外部终端（Terminal / Git Bash / WSL）；
 * - 分割线下方：打开所在文件夹（Reveal in Folder）。
 */

import React, { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, ExternalLink } from "lucide-react";
import type { ExternalIdeId } from "@shared/protocol";
import { clampFloatingPosition } from "../../lib/chat-interactions";
import { getDesktopClient } from "../../lib/client";
import {
  canOpenInExternalIde,
  openTargetInExternalIde,
  useExternalIdes
} from "../../lib/external-ide";
import { useT, type Locale } from "../../lib/i18n";
import { sanitizeUserFacingError } from "../../lib/sanitize-notice";
import { isImeComposingKeyEvent } from "../../lib/useImeSafeEnter";
import { useMenuNavigation } from "../../lib/useMenuNavigation";
import { useDesktopStore } from "../../store/useDesktopStore";
import { ExternalAppIcon } from "./ExternalAppIcons";

export interface ExternalIdeOpenButtonProps {
  locale: Locale;
  targetPath: string;
  getLine?: () => number | undefined;
  getColumn?: () => number | undefined;
  variant?: "split" | "icon";
  size?: "sm" | "md";
  testId?: string;
  ariaLabel?: string;
  className?: string;
  onOpened?: () => void;
}

const TERMINAL_IDS = new Set<ExternalIdeId>(["terminal", "git-bash", "wsl"]);
const HOVER_OPEN_DELAY_MS = 100;
const HOVER_CLOSE_DELAY_MS = 170;

export const ExternalIdeOpenButton: React.FC<ExternalIdeOpenButtonProps> = ({
  locale,
  targetPath,
  getLine,
  getColumn,
  variant = "split",
  size = "sm",
  testId,
  ariaLabel,
  className,
  onOpened
}) => {
  const t = useT(locale);
  const supported = canOpenInExternalIde();
  const { availableIdes, activeIde, setPreferredIde, refresh } = useExternalIdes(supported);

  const [open, setOpen] = useState(false);
  const [openedByKeyboard, setOpenedByKeyboard] = useState(false);
  const [menuPos, setMenuPos] = useState<{ left: number; top: number } | null>(null);
  const anchorRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerBtnRef = useRef<HTMLButtonElement>(null);
  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);

  const clearTimers = useCallback(() => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const closeMenu = useCallback(() => {
    clearTimers();
    setOpen(false);
    setOpenedByKeyboard(false);
  }, [clearTimers]);

  useEffect(() => () => clearTimers(), [clearTimers]);

  useMenuNavigation(menuRef, open && openedByKeyboard, closeMenu);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (isImeComposingKeyEvent(e)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeMenu();
        triggerBtnRef.current?.focus({ preventScroll: true });
      }
    };
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        target &&
        !anchorRef.current?.contains(target) &&
        !menuRef.current?.contains(target)
      ) {
        closeMenu();
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("mousedown", onPointerDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("mousedown", onPointerDown);
    };
  }, [open, closeMenu]);

  if (!supported || !targetPath) return null;

  const ideApps = availableIdes.filter((item) => !TERMINAL_IDS.has(item.id));
  const terminalApps = availableIdes.filter((item) => TERMINAL_IDS.has(item.id));
  const canRevealOrSystemOpen = typeof getDesktopClient().openPath === "function";

  const computePos = () => {
    const rect = anchorRef.current?.getBoundingClientRect();
    if (!rect || typeof window === "undefined") return;
    const width = 208;
    const itemCount = ideApps.length + terminalApps.length + (canRevealOrSystemOpen ? 2 : 0);
    const estHeight = Math.max(88, Math.min(360, itemCount * 32 + 28));
    const pos = clampFloatingPosition(
      { x: rect.left, y: rect.bottom + 5 },
      { width, height: estHeight },
      { width: window.innerWidth, height: window.innerHeight }
    );
    setMenuPos(pos);
  };

  const openMenuNow = (viaKeyboard = false) => {
    clearTimers();
    void refresh(false);
    computePos();
    setOpenedByKeyboard(viaKeyboard);
    setOpen(true);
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
      setOpenedByKeyboard(false);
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
      setOpenedByKeyboard(false);
    }, HOVER_CLOSE_DELAY_MS);
  };

  const launchIde = (ideId?: ExternalIdeId) => {
    clearTimers();
    setOpen(false);
    // 仅当用户选择图形 IDE 时更新默认首选，临时点击 Terminal/Git Bash/WSL 不劫持编辑器偏好
    if (ideId && !TERMINAL_IDS.has(ideId)) {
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

  const openSystemDefault = () => {
    clearTimers();
    setOpen(false);
    void getDesktopClient()
      .openPath?.(targetPath, { mode: "open" })
      ?.catch((err) => {
        useDesktopStore.setState({ permissionNotice: sanitizeUserFacingError(err) });
      });
    onOpened?.();
  };

  const revealInFolder = () => {
    clearTimers();
    setOpen(false);
    void getDesktopClient()
      .openPath?.(targetPath, { mode: "reveal" })
      ?.catch((err) => {
        useDesktopStore.setState({ permissionNotice: sanitizeUserFacingError(err) });
      });
    onOpened?.();
  };

  const resolvedAriaLabel =
    ariaLabel ||
    (activeIde
      ? t("ccs.files.openInIdeNamed", { ide: activeIde.label })
      : t("a11y.openInExternalIde"));

  const rowCls =
    "flex w-full items-center justify-between gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]";

  const popoverNode =
    open && menuPos ? (
      <div
        ref={menuRef}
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
        className="z-[70] w-[208px] rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-1.5 text-[var(--text-primary)]"
      >
        {ideApps.map((ide) => {
          const isCurrent = activeIde?.id === ide.id;
          return (
            <button
              key={ide.id}
              type="button"
              role="menuitem"
              data-testid={`external-ide-option-${ide.id}`}
              onClick={(e) => {
                e.stopPropagation();
                launchIde(ide.id);
              }}
              className={rowCls}
            >
              <span className="flex min-w-0 items-center gap-2.5">
                <ExternalAppIcon id={ide.id} className="h-4 w-4 shrink-0" />
                <span className="truncate">{ide.label}</span>
              </span>
              {isCurrent && <Check className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />}
            </button>
          );
        })}

        {canRevealOrSystemOpen && (
          <button
            type="button"
            role="menuitem"
            data-testid="external-ide-option-default-app"
            onClick={(e) => {
              e.stopPropagation();
              openSystemDefault();
            }}
            className={rowCls}
          >
            <span className="flex min-w-0 items-center gap-2.5">
              <ExternalAppIcon id="default-app" className="h-4 w-4 shrink-0" />
              <span className="truncate">{t("ccs.files.openDefaultApp")}</span>
            </span>
          </button>
        )}

        {terminalApps.map((term) => {
          const isCurrent = activeIde?.id === term.id;
          return (
            <button
              key={term.id}
              type="button"
              role="menuitem"
              data-testid={`external-ide-option-${term.id}`}
              onClick={(e) => {
                e.stopPropagation();
                launchIde(term.id);
              }}
              className={rowCls}
            >
              <span className="flex min-w-0 items-center gap-2.5">
                <ExternalAppIcon id={term.id} className="h-4 w-4 shrink-0" />
                <span className="truncate">{term.label}</span>
              </span>
              {isCurrent && <Check className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />}
            </button>
          );
        })}

        {canRevealOrSystemOpen && (
          <>
            <div className="my-1.5 border-t border-[var(--border-subtle)]" />
            <button
              type="button"
              role="menuitem"
              data-testid="external-ide-option-reveal"
              onClick={(e) => {
                e.stopPropagation();
                revealInFolder();
              }}
              className={rowCls}
            >
              <span className="truncate">{t("ccs.files.revealInFolder")}</span>
            </button>
          </>
        )}
      </div>
    ) : null;

  const heightCls = size === "md" ? "h-7 text-[12px]" : "h-6 text-[10.5px]";
  const iconCls = size === "md" ? "h-3.5 w-3.5 shrink-0" : "h-3 w-3 shrink-0";

  return (
    <div
      ref={anchorRef}
      role="group"
      aria-label={resolvedAriaLabel}
      className="app-no-drag inline-flex shrink-0 items-center"
    >
      {variant === "icon" ? (
        <button
          ref={triggerBtnRef}
          type="button"
          data-testid={testId}
          aria-label={resolvedAriaLabel}
          aria-haspopup="menu"
          aria-expanded={open}
          onMouseEnter={scheduleOpen}
          onMouseLeave={scheduleClose}
          onKeyDown={(e) => {
            if (isImeComposingKeyEvent(e)) return;
            if (e.key === "ArrowDown" || (e.altKey && e.key === "ArrowDown")) {
              e.preventDefault();
              e.stopPropagation();
              openMenuNow(true);
            }
          }}
          onClick={(e) => {
            e.stopPropagation();
            launchIde(activeIde?.id);
          }}
          className={
            className ||
            "rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--accent-primary)]"
          }
        >
          <ExternalLink className="h-3 w-3" />
        </button>
      ) : (
        <div
          className={
            className ||
            `inline-flex ${heightCls} items-stretch overflow-hidden rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--border-strong)]`
          }
        >
          <button
            type="button"
            data-testid={testId}
            aria-label={resolvedAriaLabel}
            onMouseEnter={scheduleOpen}
            onMouseLeave={scheduleClose}
            onClick={() => (activeIde ? launchIde(activeIde.id) : openSystemDefault())}
            className="inline-flex items-center gap-1.5 pl-2 pr-1.5 transition-colors hover:bg-[var(--bg-hover)]"
          >
            <ExternalAppIcon id={activeIde?.id ?? "default-app"} className={iconCls} />
            <span>{t("ccs.files.openBtn")}</span>
          </button>
          <span className="my-1 w-px bg-[var(--border-subtle)]" />
          <button
            ref={triggerBtnRef}
            type="button"
            aria-label={t("ccs.files.externalIdeChoose")}
            aria-haspopup="menu"
            aria-expanded={open}
            onMouseEnter={scheduleOpen}
            onMouseLeave={scheduleClose}
            onKeyDown={(e) => {
              if (isImeComposingKeyEvent(e)) return;
              if (e.key === "ArrowDown" || (e.altKey && e.key === "ArrowDown")) {
                e.preventDefault();
                e.stopPropagation();
                openMenuNow(true);
              }
            }}
            onClick={(e) => {
              e.stopPropagation();
              if (open) closeMenu();
              else openMenuNow(true);
            }}
            className="inline-flex items-center justify-center px-1.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <ChevronDown className="h-3 w-3" />
          </button>
        </div>
      )}
      {popoverNode &&
        (typeof document !== "undefined" && document.body
          ? createPortal(popoverNode, document.body)
          : popoverNode)}
    </div>
  );
};
