import React, { useRef } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, Flame, X } from "lucide-react";
import { createTranslator, type Locale } from "../lib/i18n";
import { useFocusTrap } from "../lib/useFocusTrap";

export interface ZenModeConfirmModalProps {
  open: boolean;
  locale: Locale;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * Zen 全放行模式高危风险二次确认弹窗：
 * 在无视所有风险检查与沙箱约束前，向用户明确告知副作用并要求显式确认。
 */
export const ZenModeConfirmModal: React.FC<ZenModeConfirmModalProps> = ({
  open,
  locale,
  onConfirm,
  onCancel
}) => {
  const t = createTranslator(locale);
  const dialogRef = useRef<HTMLDivElement>(null);

  useFocusTrap(dialogRef, {
    active: open,
    onEscape: onCancel
  });

  if (!open) return null;

  const risks = [
    t("ccs.composer.zenModalRisk1"),
    t("ccs.composer.zenModalRisk2"),
    t("ccs.composer.zenModalRisk3"),
    t("ccs.composer.zenModalRisk4")
  ];

  const modalNode = (
    <div
      ref={dialogRef}
      data-testid="zen-mode-confirm-modal"
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
    >
      <div className="w-full max-w-lg rounded-2xl border border-[var(--status-danger)]/45 bg-[var(--bg-surface)] p-5 text-[var(--text-primary)] shadow-2xl">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5 text-[var(--status-danger)]">
            <Flame className="h-5 w-5 shrink-0" />
            <h2 className="text-[15px] font-semibold text-[var(--text-primary)]">
              {t("ccs.composer.zenModalTitle")}
            </h2>
          </div>
          <button
            type="button"
            onClick={onCancel}
            aria-label={t("ccs.composer.zenModalCloseAria")}
            className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <p className="mt-2.5 text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
          {t("ccs.composer.zenModalSubtitle")}
        </p>

        <ul className="mt-3 space-y-2 rounded-xl border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] p-3 text-[12px] leading-relaxed text-[var(--text-primary)]">
          {risks.map((riskText) => (
            <li key={riskText} className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--status-danger)]" />
              <span>{riskText}</span>
            </li>
          ))}
        </ul>

        <div className="mt-4 flex flex-wrap items-center justify-end gap-2.5">
          <button
            type="button"
            data-testid="zen-mode-confirm-cancel"
            onClick={onCancel}
            className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
          >
            {t("common.cancel")}
          </button>
          <button
            type="button"
            data-testid="zen-mode-confirm-accept"
            onClick={onConfirm}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--status-danger)] px-3.5 py-1.5 text-[12px] font-semibold text-[var(--status-danger-ink)] hover:opacity-90"
          >
            <Flame className="h-3.5 w-3.5" />
            <span>{t("ccs.composer.zenModalConfirm")}</span>
          </button>
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(modalNode, document.body) : modalNode;
};
