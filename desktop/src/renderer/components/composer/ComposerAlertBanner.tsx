import React from "react";
import { X } from "lucide-react";
import { useT } from "../../lib/i18n";

const dismissLabels = {
  permission: "ccs.composer.dismissNotice",
  submit: "ccs.composer.dismissError",
  attachment: "ccs.composer.dismissAttachError"
} as const;

export const ComposerAlertBanner: React.FC<{
  kind: keyof typeof dismissLabels;
  message: string | null | undefined;
  onDismiss: () => void;
}> = ({ kind, message, onDismiss }) => {
  const t = useT();
  if (!message) return null;

  const compact = kind === "attachment";
  const spacing = compact
    ? "mt-1.5 rounded-lg px-2.5 py-1 text-[11px]"
    : "mb-2 rounded-xl px-3 py-1.5 text-[11.5px]";

  return (
    <div
      data-testid={kind === "submit" ? "composer-submit-error" : undefined}
      role="alert"
      className={`flex items-center justify-between gap-2 border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] text-[var(--status-danger)] ${spacing}`}
    >
      <span className="truncate">{message}</span>
      <button type="button" onClick={onDismiss} aria-label={t(dismissLabels[kind])} className="rounded p-0.5 opacity-80 hover:opacity-100">
        <X className={compact ? "h-3 w-3" : "h-3.5 w-3.5"} />
      </button>
    </div>
  );
};
