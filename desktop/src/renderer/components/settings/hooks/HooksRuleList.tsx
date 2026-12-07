import React from "react";
import { ArrowDown, ArrowUp, Clock, Pencil, Plus, Trash2 } from "lucide-react";
import { HOOK_STARTER_PRESETS, type HookRule } from "../../../lib/hooks-model";
import { selectByLocale, useT } from "../../../lib/i18n";
import { ToggleSwitch } from "../SettingsPrimitives";
import { failurePolicyBadgeClass } from "./hooks-panel-helpers";

export const HooksRuleList: React.FC<{
  localeOverride?: "zh" | "en";
  hooks: HookRule[];
  filteredHooks: HookRule[];
  confirmDeleteId: string | null;
  onQuickAddPreset: (presetIndex: number) => void;
  onToggleRule: (id: string, nextEnabled: boolean) => void;
  onReorderRule: (id: string, direction: "up" | "down") => void;
  onEditRule: (rule: HookRule) => void;
  onRequestDeleteRule: (id: string | null) => void;
  onConfirmDeleteRule: (id: string) => void;
}> = ({
  localeOverride,
  hooks,
  filteredHooks,
  confirmDeleteId,
  onQuickAddPreset,
  onToggleRule,
  onReorderRule,
  onEditRule,
  onRequestDeleteRule,
  onConfirmDeleteRule
}) => {
  const t = useT(localeOverride);
  const locale = t.locale;

  return (
    <>
      {/* 快捷模板条 */}
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-[11px] text-[var(--text-muted)]">
          {t("hooks.quickPresets")}
        </span>
        {HOOK_STARTER_PRESETS.map((preset, idx) => (
          <button
            key={preset.key}
            type="button"
            onClick={() => onQuickAddPreset(idx)}
            className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] transition-colors hover:border-[var(--accent-primary)]/55 hover:text-[var(--accent-primary)]"
          >
            <Plus className="h-3 w-3" />
            <span>{selectByLocale(locale, preset.labelZh, preset.labelEn)}</span>
          </button>
        ))}
      </div>

      {/* Hook 规则列表 */}
      {filteredHooks.length === 0 ? (
        <div className="rounded-xl border border-dashed border-[var(--border-subtle)] px-4 py-8 text-center">
          <p className="text-[12.5px] font-medium text-[var(--text-secondary)]">
            {hooks.length === 0 ? t("hooks.emptyNoHooks") : t("hooks.emptyNoMatch")}
          </p>
          <p className="mt-1 text-[11.5px] text-[var(--text-muted)]">
            {t("hooks.emptyHint")}
          </p>
        </div>
      ) : (
        <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/65">
          {filteredHooks.map((rule) => {
            const fullIndex = hooks.findIndex((item) => item.id === rule.id);
            const confirming = confirmDeleteId === rule.id;
            const cmdLine = [rule.command, ...rule.args].join(" ");
            return (
              <div
                key={rule.id}
                className={`flex flex-col gap-2.5 px-4 py-3 sm:flex-row sm:items-start sm:justify-between ${
                  rule.enabled ? "" : "opacity-65"
                }`}
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[13px] font-semibold text-[var(--text-primary)]">
                      {rule.name}
                    </span>
                    <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                      {rule.id}
                    </span>
                    <span className="rounded border border-[var(--accent-primary)]/35 bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[var(--accent-primary)]">
                      {rule.event}
                    </span>
                    <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                      matcher: {rule.matcher}
                    </span>
                    <span
                      className={`rounded border px-1.5 py-0.5 font-mono text-[10px] ${failurePolicyBadgeClass(rule.onFailure)}`}
                    >
                      {rule.onFailure}
                    </span>
                    <span className="inline-flex items-center gap-0.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                      <Clock className="h-2.5 w-2.5" />
                      {rule.timeoutMs}ms
                    </span>
                    {rule.scope && (
                      <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                        {rule.scope}
                      </span>
                    )}
                  </div>

                  <div className="truncate rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/75 px-2 py-1 font-mono text-[11px] text-[var(--text-secondary)]">
                    {cmdLine}
                  </div>

                  {rule.description && (
                    <p className="text-[11.5px] text-[var(--text-muted)]">{rule.description}</p>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-1 self-end sm:self-center">
                  <ToggleSwitch
                    checked={rule.enabled}
                    label={t("hooks.toggleNamedRule", { name: rule.name })}
                    onChange={(next) => onToggleRule(rule.id, next)}
                  />
                  <button
                    type="button"
                    disabled={fullIndex <= 0}
                    onClick={() => onReorderRule(rule.id, "up")}
                    title={t("hooks.moveUp")}
                    aria-label={t("hooks.moveUp")}
                    className="rounded p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-30"
                  >
                    <ArrowUp className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    disabled={fullIndex === -1 || fullIndex >= hooks.length - 1}
                    onClick={() => onReorderRule(rule.id, "down")}
                    title={t("hooks.moveDown")}
                    aria-label={t("hooks.moveDown")}
                    className="rounded p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-30"
                  >
                    <ArrowDown className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => onEditRule(rule)}
                    title={t("hooks.edit")}
                    aria-label={t("hooks.edit")}
                    className="rounded p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <Pencil className="h-3.5 w-3.5" />
                  </button>

                  {confirming ? (
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => onConfirmDeleteRule(rule.id)}
                        className="rounded border border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--status-danger)]"
                      >
                        {t("hooks.confirmDelete")}
                      </button>
                      <button
                        type="button"
                        onClick={() => onRequestDeleteRule(null)}
                        className="rounded border border-[var(--border-subtle)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)]"
                      >
                        {t("common.cancel")}
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => onRequestDeleteRule(rule.id)}
                      title={t("hooks.delete")}
                      aria-label={t("hooks.delete")}
                      className="rounded p-1.5 text-[var(--text-muted)] hover:bg-[var(--status-danger-soft)] hover:text-[var(--status-danger)]"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </>
  );
};
