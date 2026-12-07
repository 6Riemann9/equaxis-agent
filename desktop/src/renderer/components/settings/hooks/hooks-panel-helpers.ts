import type { TranslatorFn } from "../../../lib/i18n";
import type { HookFailurePolicy, HookRuleStatus } from "../../../lib/hooks-model";

export type PanelMode = "rules" | "logs";

export function failurePolicyBadgeClass(policy: HookFailurePolicy): string {
  switch (policy) {
    case "block":
      return "border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)] text-[var(--status-danger)]";
    case "warn":
      return "border-[var(--status-warn)]/45 bg-[var(--status-warn-soft)] text-[var(--status-warn)]";
    case "ignore":
    default:
      return "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-muted)]";
  }
}

export function logStatusBadgeClass(status: HookRuleStatus): string {
  switch (status) {
    case "ok":
      return "border-[var(--status-ok)]/45 bg-[var(--status-ok-soft)] text-[var(--status-ok)]";
    case "warn":
      return "border-[var(--status-warn)]/45 bg-[var(--status-warn-soft)] text-[var(--status-warn)]";
    case "blocked":
    case "timeout":
    case "error":
    default:
      return "border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)] text-[var(--status-danger)]";
  }
}

export function logStatusLabel(status: HookRuleStatus, t: TranslatorFn): string {
  switch (status) {
    case "ok":
      return t("hooks.status.ok");
    case "blocked":
      return t("hooks.status.blocked");
    case "warn":
      return t("hooks.status.warn");
    case "timeout":
      return t("hooks.status.timeout");
    case "error":
    default:
      return t("hooks.status.error");
  }
}

export function policyLabel(policy: HookFailurePolicy, t: TranslatorFn): string {
  switch (policy) {
    case "block":
      return t("hooks.policy.block");
    case "warn":
      return t("hooks.policy.warn");
    case "ignore":
      return t("hooks.policy.ignore");
  }
}

export function formatLogTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  });
}
