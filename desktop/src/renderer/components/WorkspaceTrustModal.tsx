import React, { useRef } from "react";
import { ShieldAlert, ShieldCheck, X } from "lucide-react";
import type { WorkspaceTrustStatus } from "@shared/protocol";
import { createTranslator } from "../lib/i18n";
import { useFocusTrap } from "../lib/useFocusTrap";

export interface WorkspaceTrustModalProps {
  locale: "zh" | "en";
  status: WorkspaceTrustStatus;
  submitting: boolean;
  errorMessage?: string | null;
  onTrust: () => void;
  onKeepRestricted: () => void;
}

/**
 * 工作区可执行配置信任拦截对话框：
 * 当切入包含 `.pi/hooks.json` / `.pi/mcp.json` / 自定义 `.pi/extensions` 的未受信目录时阻塞提示。
 */
export const WorkspaceTrustModal: React.FC<WorkspaceTrustModalProps> = ({
  locale,
  status,
  submitting,
  errorMessage = null,
  onTrust,
  onKeepRestricted
}) => {
  const t = createTranslator(locale);
  const fingerprintChanged = status.reason === "git_fingerprint_changed";
  const dialogRef = useRef<HTMLDivElement>(null);

  useFocusTrap(dialogRef, {
    active: true,
    onEscape: () => {
      if (!submitting) onKeepRestricted();
    }
  });

  return (
    <div
      ref={dialogRef}
      data-testid="workspace-trust-modal"
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
    >
      <div className="w-full max-w-lg rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-5 text-[var(--text-primary)] shadow-2xl">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5 text-[var(--status-warn)]">
            <ShieldAlert className="h-5 w-5 shrink-0" />
            <h2 className="text-[15px] font-semibold text-[var(--text-primary)]">
              {fingerprintChanged
                ? t("vm.trustModal.titleOriginChanged")
                : t("vm.trustModal.titleExecutable")}
            </h2>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onKeepRestricted}
            aria-label={t("vm.trustModal.closeAria")}
            className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <p className="mt-2.5 text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
          {t("vm.trustModal.body")}
        </p>

        <div className="mt-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-3 text-[11.5px]">
          <div className="truncate font-mono text-[var(--text-primary)]" title={status.cwd}>
            {status.cwd}
          </div>
          {status.riskItems.length > 0 && (
            <ul className="mt-2 flex flex-wrap gap-1.5">
              {status.riskItems.map((item) => (
                <li
                  key={item}
                  className="rounded-md border border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--status-warn)]"
                >
                  {item}
                </li>
              ))}
            </ul>
          )}
        </div>

        {errorMessage && (
          <div
            role="alert"
            className="mt-3 rounded-lg border border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] px-3 py-2 text-[12px] text-[var(--status-danger)]"
          >
            {errorMessage}
          </div>
        )}

        <div className="mt-4 flex flex-wrap items-center justify-end gap-2.5">
          <button
            type="button"
            data-testid="workspace-trust-restrict-btn"
            disabled={submitting}
            onClick={onKeepRestricted}
            className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
          >
            {t("vm.trustModal.keepRestrictedBtn")}
          </button>
          <button
            type="button"
            data-testid="workspace-trust-approve-btn"
            disabled={submitting}
            onClick={onTrust}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
          >
            <ShieldCheck className="h-3.5 w-3.5" />
            <span>{t("vm.trustModal.trustBtn")}</span>
          </button>
        </div>
      </div>
    </div>
  );
};
