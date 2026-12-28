import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { EqIcon } from "../EquaxisIcons";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Flame,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Sparkles
} from "lucide-react";
import { PERMISSION_MODES, type PermissionMode, type PermissionModeMeta } from "@shared/protocol";
import { formatShortcutForDisplay } from "@shared/shortcuts";
import { createTranslator, type Locale, selectByLocale, useT } from "../../lib/i18n";
import { partitionDesktopPermissionModes } from "../../lib/permission-defaults";
import { useMenuNavigation } from "../../lib/useMenuNavigation";
import { useDesktopStore } from "../../store/useDesktopStore";
import { ZenModeConfirmModal } from "../ZenModeConfirmModal";

/** 获取权限模式展示标签 */
export function getPermissionLabel(mode: PermissionMode, locale: Locale): string {
  const t = createTranslator(locale);
  switch (mode) {
    case "default":
      return t("ccs.composer.permDefault");
    case "acceptEdits":
      return t("ccs.composer.permAcceptEdits");
    case "plan":
      return "Plan mode";
    case "auto":
      return "Auto";
    case "dontAsk":
      return "Don't ask";
    case "bypass":
      return "Bypass";
    case "zen":
      return t("ccs.composer.permZen");
  }
}

/** 权限模式图标 */
export function ModeIcon({
  mode,
  className = "h-3.5 w-3.5"
}: {
  mode: PermissionMode;
  className?: string;
}) {
  switch (mode) {
    case "plan":
      return <EqIcon name="lock" size={14} className={`${className} text-[var(--status-warn)]`} />;
    case "acceptEdits":
      return <ShieldCheck className={`${className} text-[var(--status-ok)]`} />;
    case "auto":
      return <Sparkles className={`${className} text-[var(--accent-primary)]`} />;
    case "bypass":
      return <ShieldAlert className={`${className} text-[var(--status-danger)]`} />;
    case "zen":
      return <Flame className={`${className} text-[var(--status-danger)]`} />;
    default:
      return <Shield className={`${className} text-[var(--text-secondary)]`} />;
  }
}

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

/** 权限模式选择弹层 */
export const ComposerPermissionMenu: React.FC<{
  open: boolean;
  onClose: () => void;
  onRequestZen?: () => void;
  sessionId?: string;
  permissionMode?: PermissionMode;
}> = ({ open, onClose, onRequestZen, sessionId, permissionMode: permissionModeProp }) => {
  const locale = useDesktopStore((s) => s.locale);
  const bootstrap = useDesktopStore((s) => s.bootstrap);
  const storePermissionMode = useDesktopStore((s) => s.permissionMode);
  const permissionMode = permissionModeProp ?? storePermissionMode;
  const settings = useDesktopStore((s) => s.settings);
  const setPermissionMode = useDesktopStore((s) => s.setPermissionMode);
  const t = useT(locale);
  const sandboxed = Boolean(bootstrap?.sandboxed);
  const [zenConfirmOpen, setZenConfirmOpen] = useState(false);
  const [advancedOverride, setAdvancedOverride] = useState<boolean | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [menuBounds, setMenuBounds] = useState<{ maxHeight?: number; placeBelow?: boolean }>({});

  const { primary, advanced, isCurrentAdvanced } = partitionDesktopPermissionModes({
    modes: PERMISSION_MODES,
    sandboxed,
    currentMode: permissionMode
  });
  const recommendedModes = primary.filter((meta) => !meta.unrestricted && meta.id !== "zen");
  const highRiskModes = primary.filter((meta) => meta.unrestricted || meta.id === "zen");
  const advancedOpen = advancedOverride ?? isCurrentAdvanced;

  const closeMenu = useCallback(() => {
    setAdvancedOverride(null);
    onClose();
  }, [onClose]);

  useMenuNavigation(menuRef, open, closeMenu);

  useIsomorphicLayoutEffect(() => {
    if (!open) {
      setMenuBounds({});
      setAdvancedOverride(null);
      return;
    }
    const updateBounds = () => {
      const el = menuRef.current;
      const anchor = el?.parentElement;
      if (!el || !anchor) return;
      const anchorRect = anchor.getBoundingClientRect();
      let clipTop = 8;
      let clipBottom = window.innerHeight - 8;
      let ancestor = anchor.parentElement;
      while (ancestor) {
        const style = window.getComputedStyle(ancestor);
        if (/(hidden|auto|scroll|clip)/.test(`${style.overflow} ${style.overflowY}`)) {
          const rect = ancestor.getBoundingClientRect();
          clipTop = Math.max(clipTop, rect.top + 8);
          clipBottom = Math.min(clipBottom, rect.bottom - 8);
        }
        ancestor = ancestor.parentElement;
      }
      const spaceAbove = Math.max(88, Math.floor(anchorRect.top - clipTop));
      const spaceBelow = Math.max(88, Math.floor(clipBottom - anchorRect.bottom - 8));
      const placeBelow = spaceAbove < 120 && spaceBelow > spaceAbove + 36;
      const available = placeBelow ? spaceBelow : spaceAbove;
      setMenuBounds({
        placeBelow,
        maxHeight: Math.min(384, available)
      });
    };
    updateBounds();
    window.addEventListener("resize", updateBounds);
    return () => window.removeEventListener("resize", updateBounds);
  }, [open, advancedOpen]);

  if (!open && !zenConfirmOpen) return null;

  /** 渲染单个权限模式选项按钮 */
  const renderModeOption = (meta: PermissionModeMeta) => {
    const selected = meta.id === permissionMode;
    const bypassBlocked = Boolean(meta.requiresSandbox && !sandboxed);
    const isUnrestricted = Boolean(meta.unrestricted || meta.id === "zen");
    return (
      <button
        key={meta.id}
        type="button"
        role="menuitemradio"
        aria-checked={selected}
        data-testid={`composer-perm-option-${meta.id}`}
        disabled={bypassBlocked}
        onClick={async () => {
          if (meta.id === "zen" && permissionMode !== "zen") {
            closeMenu();
            if (onRequestZen) {
              onRequestZen();
            } else {
              setZenConfirmOpen(true);
            }
            return;
          }
          await setPermissionMode(meta.id, sessionId ? { sessionId } : undefined);
          closeMenu();
        }}
        className={`flex w-full items-start gap-2.5 rounded-lg border px-2.5 py-2 text-left transition-colors ${
          bypassBlocked
            ? "cursor-not-allowed border-transparent opacity-45"
            : selected
              ? isUnrestricted
                ? "border-[var(--status-danger)]/55 bg-[var(--status-danger-soft)]/65"
                : "border-[var(--accent-primary)]/45 bg-[var(--bg-active)]"
              : isUnrestricted
                ? "border-transparent hover:bg-[var(--status-danger-soft)]/45"
                : "border-transparent hover:bg-[var(--bg-hover)]"
        }`}
      >
        <div className="mt-0.5 shrink-0">
          <ModeIcon mode={meta.id} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12px] font-semibold text-[var(--text-primary)]">
              {getPermissionLabel(meta.id, locale)}
            </span>
            <div className="flex items-center gap-1">
              {meta.readOnly && (
                <span className="rounded bg-[var(--status-warn-soft)] px-1.5 py-0.5 text-[9.5px] font-medium text-[var(--status-warn)]">
                  {t("ccs.composer.readOnlyBadge")}
                </span>
              )}
              {meta.id === "dontAsk" && (
                <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[9.5px] font-medium text-[var(--text-secondary)]">
                  {t("ccs.composer.headlessDenyBadge")}
                </span>
              )}
              {meta.requiresSandbox && (
                <span className="rounded bg-[var(--status-danger-soft)] px-1.5 py-0.5 text-[9.5px] font-medium text-[var(--status-danger)]">
                  {t("ccs.composer.sandboxOnlyBadge")}
                </span>
              )}
              {meta.unrestricted && (
                <span className="rounded bg-[var(--status-danger-soft)] px-1.5 py-0.5 text-[9.5px] font-medium text-[var(--status-danger)]">
                  {t("ccs.composer.unrestrictedBadge")}
                </span>
              )}
              {selected && <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />}
            </div>
          </div>
          <p className="mt-0.5 text-[11px] leading-snug text-[var(--text-secondary)]">
            {bypassBlocked
              ? t("sandboxOnlyBypass")
              : selectByLocale(locale, meta.descriptionZh, meta.description)}
          </p>
        </div>
      </button>
    );
  };

  return (
    <>
      {open && (
        <div
          ref={menuRef}
          role="menu"
          aria-label={t("permissionMode")}
          data-testid="composer-perm-menu"
          className={`eq-modal-enter absolute right-0 z-50 w-[340px] max-w-[calc(100vw-2rem)] max-h-[min(24rem,calc(100vh-8rem))] overflow-y-auto overscroll-contain rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-2 ${
            menuBounds.placeBelow ? "top-full mt-2" : "bottom-full mb-2"
          }`}
          style={{
            boxShadow: "var(--shadow-popover)",
            ...(menuBounds.maxHeight ? { maxHeight: `${menuBounds.maxHeight}px` } : {})
          }}
        >
          <div className="mb-1.5 flex items-center justify-between px-2 py-1">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              {t("permissionMode")}
            </span>
            <div className="flex items-center gap-1.5">
              {formatShortcutForDisplay(settings.shortcuts.cyclePermissionMode) && (
                <kbd className="rounded border border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-1.5 py-0.5 font-mono text-[9.5px] text-[var(--text-muted)]">
                  {formatShortcutForDisplay(settings.shortcuts.cyclePermissionMode)}
                </kbd>
              )}
              <span
                className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                  sandboxed
                    ? "bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                    : "bg-[var(--bg-elevated)] text-[var(--text-secondary)]"
                }`}
              >
                {sandboxed ? t("sandboxedBadge") : t("hostBadge")}
              </span>
            </div>
          </div>

          <div data-testid="composer-perm-recommended-group" className="space-y-1">
            <div className="flex items-center justify-between gap-2 px-2 pb-0.5">
              <span className="text-[10.5px] font-semibold text-[var(--text-secondary)]">
                {t("perm.group.recommendedTitle", { count: recommendedModes.length })}
              </span>
              <span className="truncate text-[10px] text-[var(--text-muted)]">
                {t("perm.group.recommendedHint")}
              </span>
            </div>
            {recommendedModes.map(renderModeOption)}
          </div>

          {highRiskModes.length > 0 && (
            <div
              data-testid="composer-perm-high-risk-group"
              className="mt-2 rounded-lg border border-[var(--status-danger)]/30 bg-[var(--status-danger-soft)]/30 p-1.5"
            >
              <div className="mb-1 flex items-center justify-between gap-2 px-1.5 py-0.5">
                <span className="inline-flex items-center gap-1 text-[10.5px] font-semibold text-[var(--status-danger)]">
                  <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span>{t("perm.group.highRiskTitle")}</span>
                </span>
                <span className="truncate text-[10px] text-[var(--status-danger)]">
                  {t("perm.group.highRiskWarning")}
                </span>
              </div>
              <div className="space-y-1">
                {highRiskModes.map(renderModeOption)}
              </div>
            </div>
          )}

          {advanced.length > 0 && (
            <div
              data-testid="composer-perm-advanced-drawer"
              className="mt-2 border-t border-[var(--border-subtle)] pt-1.5"
            >
              <button
                type="button"
                data-testid="composer-perm-advanced-toggle"
                aria-expanded={advancedOpen}
                onClick={() => setAdvancedOverride(!advancedOpen)}
                className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  {advancedOpen ? (
                    <ChevronDown className="h-3.5 w-3.5 shrink-0" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5 shrink-0" />
                  )}
                  <span className="truncate font-semibold text-[var(--text-secondary)]">
                    {t("perm.group.advancedTitle")}
                  </span>
                </span>
                <span className="shrink-0 text-[10px] text-[var(--text-muted)]">
                  {t("ccs.composer.advancedPermToggle", { count: advanced.length })}
                </span>
              </button>
              {advancedOpen && (
                <div data-testid="composer-perm-advanced-list" className="mt-1 space-y-1">
                  <p className="px-2 pb-0.5 text-[10px] text-[var(--text-muted)]">
                    {t("perm.group.advancedDesc")}
                  </p>
                  {advanced.map(renderModeOption)}
                </div>
              )}
            </div>
          )}
        </div>
      )}
      <ZenModeConfirmModal
        open={zenConfirmOpen}
        locale={locale}
        onCancel={() => setZenConfirmOpen(false)}
        onConfirm={() => {
          setZenConfirmOpen(false);
          void setPermissionMode("zen", sessionId ? { sessionId } : undefined);
        }}
      />
    </>
  );
};

/** 底部栏权限模式触发按钮 */
export const ComposerPermissionButton: React.FC<{
  onToggle: () => void;
  permissionMode?: PermissionMode;
  isOpen?: boolean;
}> = ({ onToggle, permissionMode: permissionModeProp, isOpen = false }) => {
  const locale = useDesktopStore((s) => s.locale);
  const storePermissionMode = useDesktopStore((s) => s.permissionMode);
  const permissionMode = permissionModeProp ?? storePermissionMode;
  const settings = useDesktopStore((s) => s.settings);
  const t = useT(locale);
  const shortcutHint =
    formatShortcutForDisplay(settings.shortcuts.cyclePermissionMode) || t("shiftTabHint");

  return (
    <button
      type="button"
      data-testid="composer-perm-btn"
      aria-haspopup="menu"
      aria-expanded={isOpen}
      onClick={onToggle}
      title={`${t("permissionMode")} (${shortcutHint})`}
      className={`inline-flex h-6 items-center gap-1 whitespace-nowrap rounded-md px-1.5 text-[12px] font-medium transition-colors ${
        permissionMode === "plan"
          ? "text-[var(--status-warn)] hover:bg-[var(--status-warn-soft)]"
          : permissionMode === "zen"
            ? "bg-[var(--status-danger-soft)] text-[var(--status-danger)] ring-1 ring-[var(--status-danger)]/40 hover:opacity-90"
            : permissionMode === "bypass"
              ? "text-[var(--status-danger)] hover:bg-[var(--status-danger-soft)]"
              : "text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
      }`}
    >
      {permissionMode === "zen" && <Flame className="h-3 w-3 shrink-0" />}
      <span>{getPermissionLabel(permissionMode, locale)}</span>
    </button>
  );
};
