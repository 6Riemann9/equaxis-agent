import React from "react";
import { Sparkles, X } from "lucide-react";
import {
  DEFAULT_HOOK_TIMEOUT_MS,
  HOOK_FAILURE_POLICIES,
  MAX_HOOK_TIMEOUT_MS,
  MIN_HOOK_TIMEOUT_MS,
  clampHookTimeout,
  type HookFailurePolicy,
  type HookFormDraft,
  type HookLifecycleEvent
} from "../../../lib/hooks-model";
import { useT } from "../../../lib/i18n";
import { SegmentedControl, SelectControl, ToggleSwitch } from "../SettingsPrimitives";
import { policyLabel } from "./hooks-panel-helpers";

export const HookRuleForm: React.FC<{
  localeOverride?: "zh" | "en";
  editingRuleId: string | null;
  draft: HookFormDraft;
  formErrors: string[];
  fieldErrors: Partial<Record<string, string>>;
  eventOptions: Array<{ value: HookLifecycleEvent; label: string }>;
  previewValidationOk: boolean;
  previewValidationErrorCount: number;
  onChangeDraft: React.Dispatch<React.SetStateAction<HookFormDraft>>;
  onSubmit: (e: React.FormEvent) => void;
  onCancel: () => void;
}> = ({
  localeOverride,
  editingRuleId,
  draft,
  formErrors,
  fieldErrors,
  eventOptions,
  previewValidationOk,
  previewValidationErrorCount,
  onChangeDraft,
  onSubmit,
  onCancel
}) => {
  const t = useT(localeOverride);

  return (
    <form
      noValidate
      onSubmit={onSubmit}
      className="@container space-y-3.5 rounded-xl border border-[var(--accent-primary)]/45 bg-[var(--bg-elevated)] p-4"
    >
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Sparkles className="h-4 w-4 text-[var(--accent-primary)]" />
          <span className="text-[13px] font-semibold text-[var(--text-primary)]">
            {editingRuleId
              ? t("hooks.formEditTitle", { id: editingRuleId })
              : t("hooks.formCreateTitle")}
          </span>
        </div>
        <button
          type="button"
          onClick={onCancel}
          aria-label={t("hooks.closeForm")}
          className="rounded p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="grid grid-cols-1 gap-3 @[540px]:grid-cols-2 @[760px]:grid-cols-3">
        <label className="min-w-0 space-y-1">
          <span className="block text-[11px] font-medium text-[var(--text-secondary)]">
            {t("hooks.fieldName")}
          </span>
          <input
            value={draft.name}
            onChange={(e) => onChangeDraft((prev) => ({ ...prev, name: e.target.value }))}
            placeholder={t("hooks.fieldNamePlaceholder")}
            className="h-8 w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
          />
          {fieldErrors.name && (
            <span className="block text-[10.5px] text-[var(--status-danger)]">{fieldErrors.name}</span>
          )}
        </label>

        <label className="min-w-0 space-y-1">
          <span className="block text-[11px] font-medium text-[var(--text-secondary)]">
            {t("hooks.fieldId")}
          </span>
          <input
            value={draft.id ?? ""}
            disabled={Boolean(editingRuleId)}
            onChange={(e) => onChangeDraft((prev) => ({ ...prev, id: e.target.value }))}
            placeholder="pre-bash-guard"
            className="h-8 w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)] disabled:opacity-60"
          />
          {fieldErrors.id && (
            <span className="block text-[10.5px] text-[var(--status-danger)]">{fieldErrors.id}</span>
          )}
        </label>

        <div className="min-w-0 space-y-1">
          <span className="block text-[11px] font-medium text-[var(--text-secondary)]">
            {t("hooks.fieldEvent")}
          </span>
          <SelectControl<HookLifecycleEvent>
            value={draft.event}
            options={eventOptions}
            className="w-full"
            onChange={(ev) =>
              onChangeDraft((prev) => ({
                ...prev,
                event: ev,
                matcher:
                  prev.matcher === "*" || prev.matcher === "bash"
                    ? ev === "PreToolUse" || ev === "PostToolUse"
                      ? "bash"
                      : "*"
                    : prev.matcher
              }))
            }
          />
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 @[540px]:grid-cols-2 @[760px]:grid-cols-3">
        <label className="min-w-0 space-y-1">
          <span className="block text-[11px] font-medium text-[var(--text-secondary)]">
            {t("hooks.fieldMatcher")}
          </span>
          <input
            value={draft.matcher}
            onChange={(e) => onChangeDraft((prev) => ({ ...prev, matcher: e.target.value }))}
            placeholder="* / bash / mcp__*"
            className="h-8 w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
          />
          <div className="flex flex-wrap gap-1 pt-0.5">
            {["*", "bash", "write", "mcp__*"].map((chip) => (
              <button
                key={chip}
                type="button"
                onClick={() => onChangeDraft((prev) => ({ ...prev, matcher: chip }))}
                className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)] hover:border-[var(--accent-primary)] hover:text-[var(--accent-primary)]"
              >
                {chip}
              </button>
            ))}
          </div>
          {fieldErrors.matcher && (
            <span className="block text-[10.5px] text-[var(--status-danger)]">{fieldErrors.matcher}</span>
          )}
        </label>

        <label className="min-w-0 space-y-1">
          <span className="block text-[11px] font-medium text-[var(--text-secondary)]">
            {t("hooks.fieldCommand")}
          </span>
          <input
            value={draft.command}
            onChange={(e) => onChangeDraft((prev) => ({ ...prev, command: e.target.value }))}
            placeholder="node / python3 / ./scripts/hook.mjs"
            className="h-8 w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
          />
          {fieldErrors.command && (
            <span className="block text-[10.5px] text-[var(--status-danger)]">{fieldErrors.command}</span>
          )}
        </label>

        <label className="min-w-0 space-y-1">
          <span className="block text-[11px] font-medium text-[var(--text-secondary)]">
            {t("hooks.fieldArgs")}
          </span>
          <input
            value={draft.argsText ?? ""}
            onChange={(e) => onChangeDraft((prev) => ({ ...prev, argsText: e.target.value }))}
            placeholder=".equaxis/hooks/check.mjs --strict"
            className="h-8 w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
          />
          {fieldErrors.argsText && (
            <span className="block text-[10.5px] text-[var(--status-danger)]">{fieldErrors.argsText}</span>
          )}
        </label>
      </div>

      <div className="grid grid-cols-1 gap-3 @[540px]:grid-cols-2 @[760px]:grid-cols-3">
        <label className="min-w-0 space-y-1">
          <span className="block text-[11px] font-medium text-[var(--text-secondary)]">
            {t("hooks.fieldTimeout", { min: MIN_HOOK_TIMEOUT_MS, max: MAX_HOOK_TIMEOUT_MS })}
          </span>
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="number"
              step={100}
              value={draft.timeoutMs}
              onChange={(e) =>
                onChangeDraft((prev) => ({
                  ...prev,
                  timeoutMs: e.target.value === "" ? "" : Number(e.target.value)
                }))
              }
              className="h-8 w-28 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
            />
            <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
              → {clampHookTimeout(draft.timeoutMs || DEFAULT_HOOK_TIMEOUT_MS)}ms
            </span>
          </div>
          {fieldErrors.timeoutMs && (
            <span className="block text-[10.5px] text-[var(--status-danger)]">{fieldErrors.timeoutMs}</span>
          )}
        </label>

        <div className="min-w-0 space-y-1">
          <span className="block text-[11px] font-medium text-[var(--text-secondary)]">
            {t("hooks.fieldOnFailure")}
          </span>
          <SegmentedControl<HookFailurePolicy>
            value={draft.onFailure}
            onChange={(next) => onChangeDraft((prev) => ({ ...prev, onFailure: next }))}
            options={HOOK_FAILURE_POLICIES.map((p) => ({
              value: p,
              label: policyLabel(p, t)
            }))}
          />
          {draft.onFailure === "block" && draft.event !== "PreToolUse" && (
            <span className="block text-[10.5px] text-[var(--status-warn)]">
              {t("hooks.preToolBlockOnlyNote")}
            </span>
          )}
        </div>

        <div className="flex min-w-0 items-end justify-between gap-2 pb-1">
          <div className="space-y-0.5">
            <span className="block text-[11px] font-medium text-[var(--text-secondary)]">
              {t("hooks.fieldEnableRule")}
            </span>
            <span className="block text-[10.5px] text-[var(--text-muted)]">
              {draft.enabled ? t("hooks.ruleEnabled") : t("hooks.rulePaused")}
            </span>
          </div>
          <ToggleSwitch
            checked={draft.enabled}
            label={t("hooks.toggleRuleAria")}
            onChange={(checked) => onChangeDraft((prev) => ({ ...prev, enabled: checked }))}
          />
        </div>
      </div>

      <label className="block space-y-1">
        <span className="block text-[11px] font-medium text-[var(--text-secondary)]">
          {t("hooks.fieldDescription")}
        </span>
        <input
          value={draft.description ?? ""}
          onChange={(e) => onChangeDraft((prev) => ({ ...prev, description: e.target.value }))}
          placeholder={t("hooks.fieldDescriptionPlaceholder")}
          className="h-8 w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
        />
      </label>

      {formErrors.length > 0 && (
        <div className="space-y-0.5 rounded-lg border border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] px-3 py-2 text-[11.5px] text-[var(--status-danger)]">
          {formErrors.map((err, idx) => (
            <div key={idx}>• {err}</div>
          ))}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <span className="text-[11px] text-[var(--text-muted)]">
          {previewValidationOk
            ? t("hooks.validationPassed")
            : t("hooks.validationErrorsRemaining", { count: previewValidationErrorCount })}
        </span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="rounded-lg border border-[var(--border-subtle)] px-3 py-1 text-[11.5px] text-[var(--text-secondary)]"
          >
            {t("common.cancel")}
          </button>
          <button
            type="submit"
            className="rounded-lg bg-[var(--accent-primary)] px-3.5 py-1 text-[11.5px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)]"
          >
            {editingRuleId ? t("hooks.saveChanges") : t("hooks.addRule")}
          </button>
        </div>
      </div>
    </form>
  );
};
