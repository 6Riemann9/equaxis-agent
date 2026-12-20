import React, { Suspense } from "react";
import { AlertCircle, ChevronRight, Plus, Search, X } from "lucide-react";
import { ProviderIcon } from "../ProviderIcon";
import { ModelProviderEditor } from "./ModelProviderEditor";
import { SettingSection } from "./SettingsPrimitives";
import { NEW_PROVIDER_PRESETS } from "./model-presets";
import { ModelsActiveSummaryBanner } from "./models/ModelsActiveSummaryBanner";
import { ModelsProviderListItems } from "./models/ModelsProviderListItems";
import { ModelSlotsPanel } from "./models/ModelSlotsPanel";
import { useModelsTabController } from "./models/useModelsTabController";

export { buildImportedModelEntry } from "./models/models-tab-helpers";

const ModelEvalWorkbench = React.lazy(() =>
  import("../models/ModelEvalWorkbench").then((m) => ({ default: m.ModelEvalWorkbench }))
);

export const ModelsTab: React.FC = () => {
  const ctrl = useModelsTabController();
  const { t } = ctrl;

  return (
    <div id="model-slots" className="scroll-mt-20 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] p-1 text-[12px]">
          <button
            type="button"
            data-testid="models-subtab-config"
            onClick={() => ctrl.setSubTab("config")}
            className={`rounded-md px-3 py-1 font-medium transition-colors ${
              ctrl.subTab === "config"
                ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            {t("evalBench.subTabConfig")}
          </button>
          <button
            type="button"
            data-testid="models-subtab-eval"
            onClick={() => ctrl.setSubTab("eval")}
            className={`rounded-md px-3 py-1 font-medium transition-colors ${
              ctrl.subTab === "eval"
                ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            {t("evalBench.subTabEval")}
          </button>
        </div>

        <button
          type="button"
          onClick={ctrl.selectProviderPanel}
          data-testid="jump-providers"
          className="inline-flex items-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium text-[var(--accent-primary)] hover:bg-[var(--accent-soft)]"
        >
          {t("sx.models.toProviders")} <ChevronRight className="h-3.5 w-3.5" />
        </button>
      </div>

      {ctrl.subTab === "eval" ? (
        <Suspense
          fallback={
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 p-6 text-center text-[12px] text-[var(--text-muted)]">
              {t("evalBench.loadingWorkbench")}
            </div>
          }
        >
          <ModelEvalWorkbench
            cwd={ctrl.cwd}
            locale={ctrl.locale}
            availableModels={ctrl.snapshot?.availableModels}
          />
        </Suspense>
      ) : (
        <>
          {ctrl.errorMsg && (
            <div className="flex items-start gap-2 rounded-[10px] border border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)] px-3.5 py-2.5 text-[12px] text-[var(--status-danger)]">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span className="flex-1 break-words">{ctrl.errorMsg}</span>
              <button
                type="button"
                aria-label={t("a11y.dismissError")}
                onClick={() => ctrl.setErrorMsg(null)}
                className="rounded p-0.5 hover:bg-[var(--bg-hover)]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          <ModelsActiveSummaryBanner
            cwd={ctrl.cwd}
            activeModel={ctrl.activeModel}
            activeRoute={ctrl.activeRoute}
            mainSlot={ctrl.mainSlot}
            mainRoute={ctrl.mainRoute}
            sourceLabel={ctrl.source}
            canVerify={ctrl.canVerify}
            configuredCount={ctrl.configuredCount}
            loading={ctrl.loading}
            providerMap={ctrl.providerMap}
            onSelectProviderPanel={ctrl.selectProviderPanel}
            t={t}
          />

          {/* Credentials come first when there are no models to assign. */}
          {ctrl.showAssignments && (
            <ModelSlotsPanel
              cwd={ctrl.cwd}
              snapshot={ctrl.snapshot}
              editableMain={ctrl.editableMain}
              mainScope={ctrl.mainScope}
              separateUser={ctrl.separateUser}
              providerMap={ctrl.providerMap}
              availableOptionsByProvider={ctrl.availableOptionsByProvider}
              fallbackProvider={ctrl.settings.code.fallbackProvider}
              fallbackModel={ctrl.settings.code.fallbackModel}
              fallbackCombined={ctrl.fallbackCombined}
              savedToast={ctrl.savedToast}
              loading={ctrl.loading}
              pending={ctrl.pending}
              previewId={ctrl.previewId}
              preview={ctrl.preview}
              advancedSlotsExpanded={ctrl.advancedSlotsExpanded}
              onSetEditScope={ctrl.setEditScope}
              onRefresh={() => void ctrl.loadSnapshot()}
              onClearError={() => ctrl.setErrorMsg(null)}
              onSetPreviewId={ctrl.setPreviewId}
              onApplyPreset={(id) => void ctrl.handleApplySlotPreset(id)}
              onSelectProviderPanel={ctrl.selectProviderPanel}
              onSlotChange={(slotId, val, rule) => void ctrl.handleSlotChange(slotId, val, rule)}
              onSetAdvancedSlotsExpanded={ctrl.setAdvancedSlotsExpanded}
              onFallbackModelChange={(val) => void ctrl.handleFallbackModelChange(val)}
              t={t}
            />
          )}

          <div
            ref={ctrl.providerAnchor}
            id="model-providers"
            className="flex scroll-mt-20 items-center justify-between text-xs text-[var(--text-muted)]"
          >
            {t("sx.models.connectedCount", { count: ctrl.configuredCount })}
            {ctrl.showAssignments && (
              <button
                type="button"
                className="text-[var(--accent-primary)]"
                onClick={() => ctrl.providerAnchor.current?.parentElement?.scrollIntoView({ block: "start" })}
              >
                ↑ {t("sx.models.toSlots")}
              </button>
            )}
          </div>

          <SettingSection
            title={t("sx.models.providersTitle")}
            description={t("sx.models.providersDesc")}
            action={
              <div ref={ctrl.presetMenuRef} className="relative">
                <button
                  type="button"
                  data-testid="models-add-provider-btn"
                  onClick={() => ctrl.setPresetMenuOpen((v) => !v)}
                  className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]"
                >
                  <Plus className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                  <span>{t("sx.models.addProvider")}</span>
                </button>
                {ctrl.presetMenuOpen && (
                  <div
                    className="eq-modal-enter absolute right-0 top-full z-30 mt-1.5 w-60 rounded-[10px] border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5"
                    style={{ boxShadow: "var(--shadow-popover)" }}
                  >
                    <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                      {t("sx.models.chooseTemplate")}
                    </div>
                    {NEW_PROVIDER_PRESETS.map((preset) => (
                      <button
                        key={preset.presetId}
                        type="button"
                        onClick={() => ctrl.handleCreateFromPreset(preset)}
                        className="flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-[12px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <ProviderIcon
                            providerId={preset.id}
                            api={preset.api}
                            baseUrl={preset.baseUrl}
                            size="sm"
                            showBadgeFrame
                          />
                          <span className="truncate">{t(preset.labelKey)}</span>
                        </span>
                        <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                          {preset.api.split("-")[0]}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            }
          >
            <div className="grid grid-cols-1 divide-y divide-[var(--border-subtle)] @[600px]:grid-cols-[190px_minmax(0,1fr)] @[600px]:divide-x @[600px]:divide-y-0">
              {/* 左侧服务商筛选与列表 */}
              <div className="flex min-w-0 flex-col max-h-[200px] @[600px]:max-h-none @[600px]:h-[560px]">
                <div className="border-b border-[var(--border-subtle)]/70 p-2">
                  <div className="relative flex items-center">
                    <Search className="pointer-events-none absolute left-2 h-3 w-3 text-[var(--text-muted)]" />
                    <input
                      value={ctrl.providerQuery}
                      onChange={(e) => ctrl.setProviderQuery(e.target.value)}
                      data-testid="models-provider-filter-input"
                      placeholder={t("sx.models.filterProvidersPlaceholder")}
                      aria-label={t("sx.models.filterProvidersPlaceholder")}
                      className="h-7 w-full min-w-0 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-input)] pr-6 pl-6 text-[11.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
                    />
                    {ctrl.providerQuery && (
                      <button
                        type="button"
                        aria-label={t("a11y.clearFilter")}
                        onClick={() => ctrl.setProviderQuery("")}
                        className="absolute right-1.5 rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                </div>

                <div className="max-h-56 min-h-0 flex-1 space-y-0.5 overflow-y-auto p-2 md:max-h-none">
                  <ModelsProviderListItems
                    providers={ctrl.filteredProviders}
                    selectedId={ctrl.selectedId}
                    isNewCustomDraft={Boolean(ctrl.draft?.isNewCustom)}
                    editableMain={ctrl.editableMain}
                    onSelectProvider={ctrl.handleSelectProvider}
                    t={t}
                  />
                </div>
              </div>

              {/* 右侧独立编辑面板 */}
              <ModelProviderEditor
                draft={ctrl.draft}
                locale={ctrl.locale}
                selectedProvider={ctrl.selectedProvider}
                mainSlot={ctrl.editableMain}
                mainScope={ctrl.mainScope}
                providerAvailableModels={ctrl.providerAvailableModels}
                filteredAvailableModels={ctrl.filteredAvailableModels}
                customModelIdSet={ctrl.customModelIdSet}
                catalogQuery={ctrl.catalogQuery}
                onCatalogQueryChange={ctrl.setCatalogQuery}
                newModelId={ctrl.newModelId}
                onNewModelIdChange={ctrl.setNewModelId}
                showKey={ctrl.showKey}
                onToggleShowKey={() => ctrl.setShowKey((v) => !v)}
                savingProvider={ctrl.savingProvider}
                savingSlotId={ctrl.savingSlotId}
                testingConn={ctrl.testingConn}
                testResult={ctrl.testResult}
                onDraftChange={ctrl.setDraft}
                onSetProviderAsDefault={() => void ctrl.handleSetProviderAsDefault()}
                onDeleteProvider={() => void ctrl.handleDeleteProvider()}
                onSlotChange={(slotId, val) => void ctrl.handleSlotChange(slotId, val)}
                onTestConnection={() => void ctrl.handleTestConnection()}
                onSaveProvider={() => void ctrl.handleSaveProvider()}
                onImportDiscoveredModels={ctrl.handleImportDiscoveredModels}
                onAddModel={ctrl.handleAddModel}
              />
            </div>
          </SettingSection>

          {ctrl.snapshot && (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-1 font-mono text-[10.5px] text-[var(--text-muted)] break-all">
              <span>models: {ctrl.snapshot.modelsJsonPath}</span>
              <span>auth: {ctrl.snapshot.authJsonPath}</span>
            </div>
          )}
        </>
      )}
    </div>
  );
};
