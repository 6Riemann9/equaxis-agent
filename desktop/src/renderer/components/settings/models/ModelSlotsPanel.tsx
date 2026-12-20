import React from "react";
import { Check, ChevronDown, ChevronRight, Cpu, RefreshCw, Sparkles, Star, X } from "lucide-react";
import type {
  DynamicReviewRule,
  ModelProviderSummary,
  ModelsConfigSnapshot,
  ModelSlotId,
  ModelSlotSummary
} from "@shared/protocol";
import type { TranslatorFn } from "../../../lib/i18n";
import { ProviderIcon } from "../../ProviderIcon";
import { EquaxisSelect } from "../../ui/EquaxisSelect";
import { ReviewRoutingEditor } from "../ReviewRoutingEditor";
import { SettingRow, SettingSection } from "../SettingsPrimitives";
import {
  SLOT_SCENE_PRESETS,
  type resolveSlotScenePreset,
  type SlotScenePresetId
} from "../model-presets";
import { getSlotDesc, getSlotTitle, personalReviewSlot } from "./models-tab-helpers";

type ResolvedSlotPreset = ReturnType<typeof resolveSlotScenePreset>;

export interface ModelSlotsPanelProps {
  cwd: string;
  snapshot: ModelsConfigSnapshot | null;
  editableMain: ModelSlotSummary | null;
  mainScope: "project" | "user";
  separateUser: boolean;
  providerMap: Map<string, ModelProviderSummary>;
  availableOptionsByProvider: Array<[string, Array<{ value: string; label: string }>]>;
  fallbackProvider?: string;
  fallbackModel?: string;
  fallbackCombined: string;
  savedToast: string | null;
  loading: boolean;
  pending: boolean;
  previewId: SlotScenePresetId | null;
  preview: ResolvedSlotPreset | null;
  advancedSlotsExpanded: boolean | null;
  onSetEditScope: (next: { cwd: string; target: "project" | "user" }) => void;
  onRefresh: () => void;
  onClearError: () => void;
  onSetPreviewId: (id: SlotScenePresetId | null) => void;
  onApplyPreset: (id: SlotScenePresetId) => void;
  onSelectProviderPanel: () => void;
  onSlotChange: (slotId: ModelSlotId, combinedValue: string, reviewRule?: DynamicReviewRule | null) => void;
  onSetAdvancedSlotsExpanded: (expanded: boolean) => void;
  onFallbackModelChange: (combinedValue: string) => void;
  t: TranslatorFn;
}

export const ModelSlotsPanel: React.FC<ModelSlotsPanelProps> = ({
  cwd,
  snapshot,
  editableMain,
  mainScope,
  separateUser,
  providerMap,
  availableOptionsByProvider,
  fallbackProvider,
  fallbackModel,
  fallbackCombined,
  savedToast,
  loading,
  pending,
  previewId,
  preview,
  advancedSlotsExpanded,
  onSetEditScope,
  onRefresh,
  onClearError,
  onSetPreviewId,
  onApplyPreset,
  onSelectProviderPanel,
  onSlotChange,
  onSetAdvancedSlotsExpanded,
  onFallbackModelChange,
  t
}) => {
  const allSlots = snapshot?.slots ?? [];
  const hasConfiguredSecondary = allSlots.some(
    (s) => s.slot !== "main" && (s.configured || s.reviewRule?.enabled)
  );
  const showAdvancedSlots =
    advancedSlotsExpanded !== null ? advancedSlotsExpanded : hasConfiguredSecondary;
  const visibleSlots = allSlots.filter((s) => s.slot === "main" || showAdvancedSlots);
  const hasSecondarySlots = allSlots.some((s) => s.slot !== "main");

  return (
    <SettingSection
      title={t("sx.models.slotsTitle")}
      description={t("sx.models.slotsDesc")}
      action={
        <div className="flex items-center gap-2">
          {savedToast && (
            <span className="inline-flex items-center gap-1 text-[11.5px] font-medium text-[var(--status-ok)]">
              <Check className="h-3.5 w-3.5" />
              {savedToast}
            </span>
          )}
          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
            <span>{t("sx.models.refresh")}</span>
          </button>
        </div>
      }
    >
      {/* 一键多槽位场景预设栏 */}
      <div
        data-testid="model-slot-presets-bar"
        className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)]/70 bg-[var(--bg-canvas)]/35 px-4 py-2.5"
      >
        <span className="inline-flex items-center gap-1.5 text-[11.5px] font-medium text-[var(--text-secondary)]">
          <Sparkles className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
          <span>{t("sx.models.scenePresetsLabel")}</span>
        </span>
        <div className="flex flex-wrap items-center gap-1.5">
          {SLOT_SCENE_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              data-testid={`model-slot-preset-${preset.id}`}
              title={t(preset.descKey)}
              aria-pressed={previewId === preset.id}
              disabled={pending}
              onClick={() => {
                onClearError();
                onSetPreviewId(previewId === preset.id ? null : preset.id);
              }}
              className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--accent-primary)]/50 hover:bg-[var(--accent-soft)]/40 hover:text-[var(--text-primary)] disabled:opacity-50"
            >
              {t(preset.titleKey)}
            </button>
          ))}
        </div>
      </div>

      {preview && previewId && (
        <div
          className="space-y-2 border-b border-[var(--border-subtle)] bg-[var(--accent-soft)]/30 p-4 text-xs"
          data-testid="preset-preview"
          aria-live="polite"
        >
          {preview.assignments.length ? (
            <>
              <p className="text-[var(--text-secondary)]">
                {t(SLOT_SCENE_PRESETS.find((p) => p.id === previewId)!.descKey)}
              </p>
              {preview.assignments.map((a) => (
                <div key={a.slotId} className="flex items-center justify-between gap-3">
                  <span className="shrink-0">{getSlotTitle(a.slotId, t)}</span>
                  <code className="truncate" title={`${a.provider}/${a.model}`}>
                    {a.provider}/{a.model}
                  </code>
                </div>
              ))}
              <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
                <span className="mr-auto text-[var(--text-muted)]">
                  {cwd ? t("sx.models.scopeHelp") : t("sx.models.user")}
                </span>
                <button
                  type="button"
                  onClick={() => onSetPreviewId(null)}
                  className="rounded-md px-3 py-1.5 hover:bg-[var(--bg-hover)]"
                >
                  {t("sx.models.back")}
                </button>
                <button
                  type="button"
                  disabled={pending}
                  data-testid="confirm-model-preset"
                  onClick={() => onApplyPreset(previewId)}
                  className="rounded-md bg-[var(--accent-primary)] px-3 py-1.5 font-semibold text-[var(--bg-canvas)]"
                >
                  {t("sx.models.apply")}
                </button>
              </div>
            </>
          ) : (
            <button
              type="button"
              onClick={onSelectProviderPanel}
              className="text-left text-[var(--accent-primary)]"
            >
              {t(preview.reasonKey ?? "sx.models.presetNoModel")} →
            </button>
          )}
        </div>
      )}

      {visibleSlots.map((effectiveSlot) => {
        const isMain = effectiveSlot.slot === "main";
        const needsProject = !cwd && !isMain && !personalReviewSlot(effectiveSlot.slot);
        const slot = isMain && editableMain ? editableMain : effectiveSlot;
        const dynamic = slot.reviewRule?.enabled && !slot.configured;
        const currentVal = slot.provider && slot.model ? `${slot.provider}/${slot.model}` : "";
        const slotProv = slot.provider ? providerMap.get(slot.provider) : undefined;
        const hasMissingOption =
          currentVal &&
          !(snapshot?.availableModels ?? []).some((m) => `${m.provider}/${m.id}` === currentVal);
        return (
          <React.Fragment key={slot.slot}>
            <div
              data-testid={`model-slot-row-${slot.slot}`}
              className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="flex min-w-0 flex-1 items-start gap-2.5">
                {slot.configured && slot.provider ? (
                  <ProviderIcon
                    providerId={slot.provider}
                    modelId={slot.model ?? undefined}
                    name={slotProv?.name}
                    api={slotProv?.api}
                    baseUrl={slotProv?.baseUrl}
                    size="sm"
                    showBadgeFrame
                    className="mt-0.5"
                  />
                ) : (
                  <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-[5px] bg-[var(--bg-elevated)] text-[var(--text-muted)] ring-1 ring-inset ring-[var(--border-subtle)]">
                    <Cpu className="h-3 w-3" />
                  </span>
                )}
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[13px] font-medium text-[var(--text-primary)]">
                      {getSlotTitle(slot.slot, t)}
                    </span>
                    {isMain && cwd && (
                      <div
                        role="group"
                        aria-label={t("sx.models.writeScope")}
                        className="inline-flex gap-0.5 rounded-md bg-[var(--bg-chrome)] p-0.5"
                      >
                        {(["project", "user"] as const).map((target) => (
                          <button
                            key={target}
                            type="button"
                            data-testid={`model-scope-${target}`}
                            aria-pressed={mainScope === target}
                            disabled={pending}
                            onClick={() => onSetEditScope({ cwd, target })}
                            className={`rounded px-2 py-1 text-[11px] transition-colors ${
                              mainScope === target
                                ? "bg-[var(--bg-elevated)] font-medium text-[var(--accent-primary)]"
                                : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                            }`}
                          >
                            {target === "project" ? t("sx.models.project") : t("sx.models.user")}
                          </button>
                        ))}
                      </div>
                    )}
                    {isMain && cwd && !slot.error ? null : slot.error ? (
                      <span className="rounded-md bg-[var(--status-danger-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--status-danger)]">
                        {t("sx.models.invalidSlot")}
                      </span>
                    ) : slot.configured ? (
                      <span className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-md bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--accent-primary)]">
                        {slot.slot === "main" && <Star className="h-2.5 w-2.5 shrink-0 fill-current" />}
                        <span title={slot.resolved ?? undefined} className="truncate">
                          {slot.resolved}
                        </span>
                      </span>
                    ) : (
                      <span className="rounded-md bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                        {slot.slot === "main"
                          ? t("sx.models.unsetMain")
                          : dynamic
                            ? t("sx.models.rule.title")
                            : t("sx.models.followsSession")}
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 text-[11.5px] text-[var(--text-secondary)]">
                    {slot.error
                      ? slot.error
                      : needsProject
                        ? t("sx.models.projectSlotNeedsWorkspace")
                        : isMain && separateUser
                          ? t("sx.models.maskedUser")
                          : isMain && cwd
                            ? mainScope === "project"
                              ? t("sx.models.editProject")
                              : t("sx.models.editUser")
                            : dynamic
                              ? t("sx.models.rule.active")
                              : getSlotDesc(slot.slot, t)}
                  </p>
                </div>
              </div>

              <div className="flex min-w-0 max-w-full shrink-0 items-center gap-1.5">
                <EquaxisSelect
                  ariaLabel={getSlotTitle(slot.slot, t)}
                  disabled={pending || needsProject}
                  value={currentVal}
                  onChange={(val) => onSlotChange(slot.slot, val)}
                  searchable
                  searchPlaceholder={t("sx.models.searchPlaceholder")}
                  emptyText={t("sx.models.emptyOption")}
                  className="w-full max-w-full sm:w-[240px]"
                  options={[
                    {
                      value: "",
                      label:
                        isMain && mainScope === "project"
                          ? t("sx.models.inherit")
                          : slot.slot === "main"
                            ? t("sx.models.selectDefaultPlaceholder")
                            : dynamic
                              ? t("sx.models.rule.conditional")
                              : t("sx.models.followSessionAuto")
                    },
                    ...(hasMissingOption ? [{ value: currentVal, label: currentVal }] : [])
                  ]}
                  groups={availableOptionsByProvider.map(([providerId, opts]) => ({
                    label: providerId,
                    options: opts
                  }))}
                />
                {slot.configured && (
                  <button
                    type="button"
                    aria-label={t("a11y.clearSlot")}
                    title={t("a11y.clearSlot")}
                    disabled={pending}
                    onClick={() => onSlotChange(slot.slot, "")}
                    className="flex h-8 w-8 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </div>
            {personalReviewSlot(slot.slot) && (
              <ReviewRoutingEditor
                key={JSON.stringify([slot.resolved, slot.reviewRule])}
                slot={slot}
                title={getSlotTitle(slot.slot, t)}
                t={t}
                pending={pending}
                groups={availableOptionsByProvider.map(([label, options]) => ({ label, options }))}
                onSave={(rule) => onSlotChange(slot.slot, "", rule)}
              />
            )}
          </React.Fragment>
        );
      })}

      {hasSecondarySlots && (
        <div className="border-t border-[var(--border-subtle)]/60 px-4 py-2">
          <button
            type="button"
            data-testid="model-slots-advanced-toggle"
            aria-expanded={showAdvancedSlots}
            onClick={() => onSetAdvancedSlotsExpanded(!showAdvancedSlots)}
            className="inline-flex items-center gap-1.5 text-[11.5px] font-medium text-[var(--text-muted)] transition-colors hover:text-[var(--text-primary)]"
          >
            {showAdvancedSlots ? (
              <ChevronDown className="h-3.5 w-3.5 shrink-0" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5 shrink-0" />
            )}
            <span>
              {showAdvancedSlots
                ? t("sx.models.advancedSlotsToggleHide")
                : t("sx.models.advancedSlotsToggleShow")}
            </span>
          </button>
        </div>
      )}

      <SettingRow
        icon={
          fallbackProvider ? (
            <ProviderIcon
              providerId={fallbackProvider}
              modelId={fallbackModel}
              name={providerMap.get(fallbackProvider)?.name}
              api={providerMap.get(fallbackProvider)?.api}
              baseUrl={providerMap.get(fallbackProvider)?.baseUrl}
              size="sm"
              showBadgeFrame
            />
          ) : (
            <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-[5px] bg-[var(--bg-elevated)] text-[var(--text-muted)] ring-1 ring-inset ring-[var(--border-subtle)]">
              <Cpu className="h-3 w-3" />
            </span>
          )
        }
        title={t("sx.models.fallbackTargetTitle")}
        description={t("sx.models.fallbackAdvisoryDesc")}
        control={
          <EquaxisSelect
            ariaLabel={t("sx.models.fallbackTargetTitle")}
            value={fallbackCombined}
            onChange={onFallbackModelChange}
            searchable
            searchPlaceholder={t("sx.models.searchPlaceholder")}
            emptyText={t("sx.models.emptyOption")}
            className="w-full max-w-full sm:w-[240px]"
            options={[
              {
                value: "",
                label: t("sx.models.autoPickCatalog")
              }
            ]}
            groups={availableOptionsByProvider.map(([providerId, opts]) => ({
              label: providerId,
              options: opts
            }))}
          />
        }
      />
    </SettingSection>
  );
};
