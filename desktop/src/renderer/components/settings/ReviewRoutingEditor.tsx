import React, { useEffect, useState } from "react";
import { ChevronRight } from "lucide-react";
import type { DynamicReviewRule, ModelSlotSummary } from "@shared/protocol";
import type { TranslatorFn } from "../../lib/i18n";
import { EquaxisSelect, type SelectOptionGroup } from "../ui/EquaxisSelect";

interface Props {
  slot: ModelSlotSummary;
  title: string;
  groups: SelectOptionGroup[];
  pending: boolean;
  t: TranslatorFn;
  onSave: (rule: DynamicReviewRule | null) => void;
}

const THRESHOLD_PRESETS: Record<DynamicReviewRule["metric"], readonly number[]> = {
  files: [3, 5, 10],
  lines: [100, 300, 500]
};

/** Draft changes are inert until the user explicitly saves this role's rule. */
export function ReviewRoutingEditor({ slot, title, groups, pending, t, onSave }: Props) {
  const rule = slot.reviewRule;
  const ruleMetric = rule?.metric ?? "files";
  const ruleThreshold = rule ? String(rule.threshold) : "";
  const savedModel = rule ? rule.provider + "/" + rule.model : "";
  const active = Boolean(rule?.enabled && !slot.configured);
  const [metric, setMetric] = useState<DynamicReviewRule["metric"]>(ruleMetric);
  const [count, setCount] = useState(ruleThreshold);
  const [selected, setSelected] = useState(savedModel);

  // 当外部保存、重置或切换槽位导致 reviewRule 变化时同步本地草稿态，防止陈旧表单覆盖
  useEffect(() => {
    setMetric(ruleMetric);
    setCount(ruleThreshold);
    setSelected(savedModel);
  }, [slot.slot, ruleMetric, ruleThreshold, savedModel]);

  const separator = selected.indexOf("/");
  const threshold = Number(count);
  const validNumber = Number.isSafeInteger(threshold) && threshold >= 1;
  const ready = !pending && !slot.configured && validNumber && separator > 0 && separator < selected.length - 1;
  const missing = savedModel && !groups.some((group) => group.options.some((opt) => opt.value === savedModel));
  const label = t("sx.models.rule.title");
  const button =
    "rounded-md px-3 py-1.5 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50";

  return (
    <details className="group/route min-w-0 px-4 pb-3 sm:pl-11" data-testid={"review-rule-" + slot.slot}>
      <summary className="flex min-w-0 cursor-pointer list-none flex-wrap items-center gap-1.5 rounded-md text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)] focus-visible:outline-[var(--accent-primary)] [&::-webkit-details-marker]:hidden">
        <ChevronRight className="h-3.5 w-3.5 shrink-0 transition-transform group-open/route:rotate-90" aria-hidden />
        <span className="sr-only">{title}</span>
        <span>{label}</span>
        {active && rule ? (
          <>
            <span className="rounded-full border border-[var(--accent-primary)]/35 bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--accent-primary)]">
              {t(rule.metric === "files" ? "sx.models.rule.files" : "sx.models.rule.lines")} ≥ {rule.threshold}
            </span>
            <span className="min-w-0 font-mono text-[11px] [overflow-wrap:anywhere]">→ {savedModel}</span>
          </>
        ) : (
          <span className="text-[var(--text-muted)]">{t("sx.models.rule.off")}</span>
        )}
      </summary>
      <div className="mt-2 space-y-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-chrome)] p-3 text-xs text-[var(--text-secondary)]">
        <p className="leading-relaxed">{t(slot.configured ? "sx.models.rule.fixed" : "sx.models.rule.help")}</p>
        {!slot.configured && (
          <>
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <EquaxisSelect<DynamicReviewRule["metric"]>
                size="sm"
                className="min-w-0 max-w-full"
                ariaLabel={title + " · " + t("sx.models.rule.metric")}
                value={metric}
                onChange={setMetric}
                disabled={pending}
                options={[
                  { value: "files", label: t("sx.models.rule.files") },
                  { value: "lines", label: t("sx.models.rule.lines") }
                ]}
              />
              <div className="inline-flex max-w-full items-center gap-1.5">
                <span aria-hidden>≥</span>
                <input
                  type="number"
                  min="1"
                  step="1"
                  inputMode="numeric"
                  value={count}
                  disabled={pending}
                  onChange={(event) => setCount(event.target.value)}
                  aria-invalid={Boolean(count) && !validNumber}
                  aria-label={title + " · " + t("sx.models.rule.threshold")}
                  className="h-7 w-20 min-w-0 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-xs text-[var(--text-primary)] focus-visible:outline-[var(--accent-primary)] aria-invalid:border-[var(--status-danger)]"
                />
                <div className="inline-flex items-center gap-1">
                  {THRESHOLD_PRESETS[metric].map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      disabled={pending}
                      onClick={() => setCount(String(preset))}
                      className={`rounded-full border px-2 py-0.5 font-mono text-[10.5px] transition-colors disabled:opacity-45 ${
                        count === String(preset)
                          ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                          : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      {preset}
                    </button>
                  ))}
                </div>
              </div>
              <EquaxisSelect
                size="sm"
                className="min-w-0 max-w-full flex-[1_1_180px]"
                searchable
                ariaLabel={title + " · " + t("sx.models.rule.target")}
                placeholder={t("sx.models.rule.target")}
                searchPlaceholder={t("sx.models.searchPlaceholder")}
                emptyText={t("sx.models.emptyOption")}
                value={selected}
                onChange={setSelected}
                disabled={pending}
                options={missing ? [{ value: savedModel, label: savedModel }] : []}
                groups={groups}
              />
            </div>
            {count && !validNumber && (
              <p role="alert" className="text-[var(--status-danger)]">
                {t("sx.models.rule.invalid")}
              </p>
            )}
          </>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          {rule && (
            <button
              type="button"
              className={button + " hover:bg-[var(--bg-hover)]"}
              disabled={pending}
              onClick={() => onSave(null)}
            >
              {t("sx.models.rule.remove")}
            </button>
          )}
          {active && rule && (
            <button
              type="button"
              className={button + " border border-[var(--border-subtle)] hover:bg-[var(--bg-hover)]"}
              disabled={pending}
              onClick={() => onSave({ ...rule, enabled: false })}
            >
              {t("sx.models.rule.disable")}
            </button>
          )}
          {!slot.configured && (
            <button
              type="button"
              disabled={!ready}
              className={button + " bg-[var(--accent-primary)] text-[var(--bg-canvas)] hover:bg-[var(--accent-hover)]"}
              onClick={() =>
                onSave({
                  enabled: true,
                  metric,
                  threshold,
                  provider: selected.slice(0, separator),
                  model: selected.slice(separator + 1)
                })
              }
            >
              {t(active ? "sx.models.rule.save" : "sx.models.rule.enable")}
            </button>
          )}
        </div>
      </div>
    </details>
  );
}
