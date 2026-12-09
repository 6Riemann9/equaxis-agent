import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  Cpu,
  Plus,
  RefreshCw,
  Search,
  Star,
  X
} from "lucide-react";
import type {
  ModelConnectionTestResult,
  ModelEntryConfig,
  ModelProviderSummary,
  ModelsConfigSnapshot,
  ModelSlotId
} from "@shared/protocol";
import { getDesktopClient } from "../../lib/client";
import { useT, type I18nKey, type TranslatorFn } from "../../lib/i18n";
import { pickRecommendedDefaultModel } from "../../lib/provider-icons";
import { useDesktopStore } from "../../store/useDesktopStore";
import { ProviderIcon } from "../ProviderIcon";
import { EquaxisSelect } from "../ui/EquaxisSelect";
import { ModelProviderEditor, providerToDraft, type ProviderDraft } from "./ModelProviderEditor";
import { SettingRow, SettingSection } from "./SettingsPrimitives";
import { NEW_PROVIDER_PRESETS, type ProviderPreset } from "./model-presets";

const ModelEvalWorkbench = React.lazy(() =>
  import("../models/ModelEvalWorkbench").then((m) => ({ default: m.ModelEvalWorkbench }))
);

const SLOT_LABEL_KEYS: Record<ModelSlotId, { titleKey: I18nKey; descKey: I18nKey }> = {
  main: { titleKey: "sx.models.slot.main.title", descKey: "sx.models.slot.main.desc" },
  dream: { titleKey: "sx.models.slot.dream.title", descKey: "sx.models.slot.dream.desc" },
  advisor: { titleKey: "sx.models.slot.advisor.title", descKey: "sx.models.slot.advisor.desc" },
  planner: { titleKey: "sx.models.slot.planner.title", descKey: "sx.models.slot.planner.desc" },
  worker: { titleKey: "sx.models.slot.worker.title", descKey: "sx.models.slot.worker.desc" }
};

function getSlotTitle(slot: ModelSlotId, t: TranslatorFn): string {
  const entry = SLOT_LABEL_KEYS[slot];
  return entry ? t(entry.titleKey) : slot;
}

function getSlotDesc(slot: ModelSlotId, t: TranslatorFn): string {
  const entry = SLOT_LABEL_KEYS[slot];
  return entry ? t(entry.descKey) : "";
}

export const ModelsTab: React.FC = () => {
  const cwd = useDesktopStore((s) => s.cwd);
  const settings = useDesktopStore((s) => s.settings);
  const updateSettings = useDesktopStore((s) => s.updateSettings);
  const refreshModels = useDesktopStore((s) => s.refreshModels);
  const syncProjectDefaultModel = useDesktopStore((s) => s.syncProjectDefaultModel);
  const locale = settings.appearance.locale;
  const t = useT(locale);
  const api = getDesktopClient();

  const [snapshot, setSnapshot] = useState<ModelsConfigSnapshot | null>(null);
  const [subTab, setSubTab] = useState<"config" | "eval">("config");
  const [loading, setLoading] = useState(false);
  const [selectedId, setSelectedId] = useState<string>("deepseek");
  const [draft, setDraft] = useState<ProviderDraft | null>(null);
  const [showKey, setShowKey] = useState(false);
  const [presetMenuOpen, setPresetMenuOpen] = useState(false);

  const [newModelId, setNewModelId] = useState("");
  const [providerQuery, setProviderQuery] = useState("");
  const [catalogQuery, setCatalogQuery] = useState("");
  const [savingProvider, setSavingProvider] = useState(false);
  const [savingSlotId, setSavingSlotId] = useState<ModelSlotId | null>(null);
  const [testingConn, setTestingConn] = useState(false);
  const [testResult, setTestResult] = useState<ModelConnectionTestResult | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [savedToast, setSavedToast] = useState<string | null>(null);
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;
  const loadSeqRef = useRef(0);
  const presetMenuRef = useRef<HTMLDivElement>(null);

  const showToast = (text: string) => {
    setSavedToast(text);
    window.setTimeout(() => setSavedToast(null), 1800);
  };

  useEffect(() => {
    if (!presetMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (presetMenuRef.current && !presetMenuRef.current.contains(e.target as Node)) {
        setPresetMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setPresetMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [presetMenuOpen]);

  const loadSnapshot = useCallback(
    async (preferredProviderId?: string) => {
      const seq = ++loadSeqRef.current;
      setLoading(true);
      setErrorMsg(null);
      try {
        const res = await api.modelsConfigGet({ cwd: cwd || "" });
        if (loadSeqRef.current !== seq) return;
        setSnapshot(res);
        const currentSelectedId = selectedIdRef.current;
        const targetId =
          (preferredProviderId && res.providers.some((p) => p.id === preferredProviderId)
            ? preferredProviderId
            : null) ??
          (res.providers.some((p) => p.id === currentSelectedId) ? currentSelectedId : null) ??
          res.providers[0]?.id ??
          "";
        if (targetId) {
          setSelectedId(targetId);
          selectedIdRef.current = targetId;
          const match = res.providers.find((p) => p.id === targetId);
          if (match) {
            setDraft(providerToDraft(match));
          }
        }
      } catch (err) {
        if (loadSeqRef.current === seq) {
          setErrorMsg(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (loadSeqRef.current === seq) {
          setLoading(false);
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [cwd]
  );

  useEffect(() => {
    void loadSnapshot();
  }, [loadSnapshot]);

  const selectedProvider = useMemo(
    () => snapshot?.providers.find((p) => p.id === selectedId) ?? null,
    [snapshot, selectedId]
  );

  const mainSlot = useMemo(
    () => snapshot?.slots.find((s) => s.slot === "main") ?? null,
    [snapshot]
  );

  const providerMap = useMemo(
    () => new Map((snapshot?.providers ?? []).map((p) => [p.id, p])),
    [snapshot]
  );

  const providerAvailableModels = useMemo(() => {
    const id = draft?.id?.trim();
    if (!id) return [];
    return (snapshot?.availableModels ?? []).filter((m) => m.provider === id);
  }, [snapshot?.availableModels, draft?.id]);

  const filteredAvailableModels = useMemo(() => {
    const q = catalogQuery.trim().toLowerCase();
    if (!q) return providerAvailableModels;
    return providerAvailableModels.filter(
      (m) => m.id.toLowerCase().includes(q) || (m.name && m.name.toLowerCase().includes(q))
    );
  }, [providerAvailableModels, catalogQuery]);

  const customModelIdSet = useMemo(
    () => new Set((draft?.models ?? []).map((m) => m.id)),
    [draft?.models]
  );

  const filteredProviders = useMemo(() => {
    const q = providerQuery.trim().toLowerCase();
    const list = snapshot?.providers ?? [];
    if (!q) return list;
    return list.filter(
      (p) => p.id.toLowerCase().includes(q) || (p.name && p.name.toLowerCase().includes(q))
    );
  }, [snapshot?.providers, providerQuery]);

  const availableOptionsByProvider = useMemo(() => {
    const groups = new Map<string, Array<{ value: string; label: string }>>();
    for (const m of snapshot?.availableModels ?? []) {
      const list = groups.get(m.provider) ?? [];
      list.push({
        value: `${m.provider}/${m.id}`,
        label: m.name && m.name !== m.id ? `${m.name} (${m.id})` : m.id
      });
      groups.set(m.provider, list);
    }
    return [...groups.entries()];
  }, [snapshot?.availableModels]);

  const handleSelectProvider = (provider: ModelProviderSummary) => {
    setSelectedId(provider.id);
    selectedIdRef.current = provider.id;
    setDraft(providerToDraft(provider));
    setCatalogQuery("");
    setTestResult(null);
    setErrorMsg(null);
    setShowKey(false);
    setPresetMenuOpen(false);
  };

  const handleCreateFromPreset = (preset: ProviderPreset) => {
    const existingIds = new Set((snapshot?.providers ?? []).map((p) => p.id));
    let candidateId = preset.id;
    let suffix = 2;
    if (preset.id !== "ollama") {
      while (existingIds.has(candidateId)) {
        candidateId = `${preset.id}-${suffix}`;
        suffix += 1;
      }
    } else if (existingIds.has("ollama")) {
      const existingOllama = snapshot?.providers.find((p) => p.id === "ollama");
      if (existingOllama) {
        handleSelectProvider(existingOllama);
        return;
      }
    }

    setSelectedId(candidateId);
    selectedIdRef.current = candidateId;
    setDraft({
      id: candidateId,
      isNewCustom: preset.id !== "ollama",
      name: preset.name,
      api: preset.api,
      baseUrl: preset.baseUrl,
      apiKeyInput: "",
      clearApiKey: false,
      headers: [],
      models: [
        {
          id: preset.sampleModelId,
          name: preset.sampleModelId,
          reasoning: true,
          input: ["text"]
        }
      ]
    });
    setCatalogQuery("");
    setTestResult(null);
    setErrorMsg(null);
    setPresetMenuOpen(false);
  };

  const handleSetProviderAsDefault = async () => {
    if (!draft || providerAvailableModels.length === 0 || savingSlotId) return;
    const recommended = pickRecommendedDefaultModel(draft.id, providerAvailableModels);
    if (!recommended) return;
    await handleSlotChange("main", `${draft.id}/${recommended}`);
  };

  const handleSlotChange = async (slotId: ModelSlotId, combinedValue: string) => {
    if (savingSlotId || (!cwd && slotId !== "main")) return;
    setSavingSlotId(slotId);
    setErrorMsg(null);
    try {
      let next: ModelsConfigSnapshot;
      if (!combinedValue) {
        next = await api.modelsSlotUpdate({ cwd: cwd || "", slotId, clear: true });
      } else {
        const slashIdx = combinedValue.indexOf("/");
        const provider = combinedValue.slice(0, slashIdx);
        const model = combinedValue.slice(slashIdx + 1);
        next = await api.modelsSlotUpdate({ cwd: cwd || "", slotId, provider, model });
      }
      setSnapshot(next);
      await refreshModels();
      if (slotId === "main") {
        const updatedMainSlot = next.slots.find((s) => s.slot === "main");
        if (updatedMainSlot?.configured && updatedMainSlot.provider && updatedMainSlot.model) {
          await syncProjectDefaultModel(
            { provider: updatedMainSlot.provider, id: updatedMainSlot.model },
            { applyToActive: true }
          );
        } else {
          await syncProjectDefaultModel(null, { applyToActive: false });
        }
      }
      showToast(
        slotId === "main" && combinedValue
          ? t("sx.models.toastMainUpdated")
          : t("sx.models.toastSlotUpdated")
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingSlotId(null);
    }
  };

  const handleFallbackModelChange = async (combinedValue: string) => {
    setErrorMsg(null);
    try {
      if (!combinedValue) {
        await updateSettings({ code: { fallbackProvider: "", fallbackModel: "" } }, { throwOnError: true });
        if (snapshot) {
          setSnapshot({ ...snapshot, fallbackProvider: "", fallbackModel: "" });
        }
        showToast(t("sx.models.toastFallbackCleared"));
        return;
      }
      const slashIdx = combinedValue.indexOf("/");
      const fallbackProvider = combinedValue.slice(0, slashIdx);
      const fallbackModel = combinedValue.slice(slashIdx + 1);
      await updateSettings({ code: { fallbackProvider, fallbackModel } }, { throwOnError: true });
      if (snapshot) {
        setSnapshot({ ...snapshot, fallbackProvider, fallbackModel });
      }
      showToast(t("sx.models.toastFallbackSaved"));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSaveProvider = async () => {
    if (!draft || savingProvider) return;
    const updatedId = draft.id.trim();
    if (!updatedId || updatedId.includes("/")) {
      setErrorMsg(t("sx.models.invalidProviderId"));
      return;
    }
    setSavingProvider(true);
    setErrorMsg(null);

    const headersObj: Record<string, string> = {};
    for (const h of draft.headers) {
      const k = h.key.trim();
      const v = h.value.trim();
      if (k) headersObj[k] = v;
    }

    try {
      const next = await api.modelsProviderUpsert({
        cwd: cwd || "",
        provider: {
          id: updatedId,
          name: draft.name.trim(),
          api: draft.api,
          baseUrl: draft.baseUrl.trim(),
          ...(draft.apiKeyInput.trim() ? { apiKey: draft.apiKeyInput.trim() } : {}),
          ...(draft.clearApiKey ? { clearApiKey: true } : {}),
          headers: headersObj,
          models: draft.models
        }
      });
      setSnapshot(next);
      setSelectedId(updatedId);
      selectedIdRef.current = updatedId;
      const refreshedProvider = next.providers.find((p) => p.id === updatedId);
      if (refreshedProvider) {
        setDraft(providerToDraft(refreshedProvider));
      }
      await refreshModels();
      showToast(t("sx.models.toastProviderSaved"));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingProvider(false);
    }
  };

  const handleDeleteProvider = async () => {
    if (!draft || savingProvider) return;
    setSavingProvider(true);
    setErrorMsg(null);
    try {
      const next = await api.modelsProviderDelete({ cwd: cwd || "", providerId: draft.id });
      setSnapshot(next);
      const nextSelected =
        next.providers.find((p) => p.id === draft.id) ?? next.providers[0] ?? null;
      if (nextSelected) {
        setSelectedId(nextSelected.id);
        selectedIdRef.current = nextSelected.id;
        setDraft(providerToDraft(nextSelected));
      } else {
        setDraft(null);
      }
      setTestResult(null);
      await refreshModels();
      showToast(t("sx.models.toastProviderRemoved"));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingProvider(false);
    }
  };

  const handleTestConnection = async () => {
    if (!draft || testingConn) return;
    setTestingConn(true);
    setTestResult(null);
    setErrorMsg(null);

    const headersObj: Record<string, string> = {};
    for (const h of draft.headers) {
      const k = h.key.trim();
      const v = h.value.trim();
      if (k) headersObj[k] = v;
    }

    try {
      const result = await api.modelsProviderTest({
        providerId: draft.isNewCustom ? undefined : draft.id.trim(),
        api: draft.api,
        baseUrl: draft.baseUrl.trim(),
        ...(draft.apiKeyInput.trim() ? { apiKey: draft.apiKeyInput.trim() } : {}),
        headers: headersObj
      });
      setTestResult(result);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setTestingConn(false);
    }
  };

  const handleImportDiscoveredModels = () => {
    if (!draft || !testResult || testResult.discoveredModels.length === 0) return;
    const existingIds = new Set(draft.models.map((m) => m.id));
    const additions: ModelEntryConfig[] = [];
    for (const id of testResult.discoveredModels) {
      if (!existingIds.has(id)) {
        additions.push({
          id,
          name: id,
          reasoning: /reason|r1|o1|o3|o4|thinking|sonnet|opus|pro|gpt-5/i.test(id),
          input: /vision|vl|gpt-4o|gpt-5|claude|gemini/i.test(id) ? ["text", "image"] : ["text"]
        });
      }
    }
    if (additions.length === 0) return;
    setDraft({
      ...draft,
      models: [...draft.models, ...additions]
    });
    showToast(t("sx.models.addedDiscoveredToast", { count: additions.length }));
  };

  const handleAddModel = () => {
    if (!draft) return;
    const cleanId = newModelId.trim();
    if (!cleanId) return;
    if (draft.models.some((m) => m.id === cleanId)) {
      setErrorMsg(t("sx.models.modelExistsError", { id: cleanId }));
      return;
    }
    setErrorMsg(null);
    setDraft({
      ...draft,
      models: [
        ...draft.models,
        {
          id: cleanId,
          name: cleanId,
          reasoning: true,
          input: ["text"]
        }
      ]
    });
    setNewModelId("");
  };

  const fallbackCombined =
    settings.code.fallbackProvider && settings.code.fallbackModel
      ? `${settings.code.fallbackProvider}/${settings.code.fallbackModel}`
      : "";

  return (
    <div className="space-y-6">
      <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] p-1 text-[12px]">
        <button
          type="button"
          data-testid="models-subtab-config"
          onClick={() => setSubTab("config")}
          className={`rounded-md px-3 py-1 font-medium transition-colors ${
            subTab === "config"
              ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
              : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          }`}
        >
          {t("evalBench.subTabConfig")}
        </button>
        <button
          type="button"
          data-testid="models-subtab-eval"
          onClick={() => setSubTab("eval")}
          className={`rounded-md px-3 py-1 font-medium transition-colors ${
            subTab === "eval"
              ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
              : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          }`}
        >
          {t("evalBench.subTabEval")}
        </button>
      </div>

      {subTab === "eval" ? (
        <Suspense
          fallback={
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 p-6 text-center text-[12px] text-[var(--text-muted)]">
              {t("evalBench.loadingWorkbench")}
            </div>
          }
        >
          <ModelEvalWorkbench cwd={cwd} locale={locale} availableModels={snapshot?.availableModels} />
        </Suspense>
      ) : (
        <>
          {errorMsg && (
        <div className="flex items-start gap-2 rounded-[10px] border border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)] px-3.5 py-2.5 text-[12px] text-[var(--status-danger)]">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span className="flex-1 break-words">{errorMsg}</span>
          <button
            type="button"
            aria-label={t("a11y.dismissError")}
            onClick={() => setErrorMsg(null)}
            className="rounded p-0.5 hover:bg-[var(--bg-hover)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* 1. 模型槽位与备用模型 */}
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
              onClick={() => void loadSnapshot()}
              disabled={loading}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:opacity-50"
            >
              <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
              <span>{t("sx.models.refresh")}</span>
            </button>
          </div>
        }
      >
        {(snapshot?.slots ?? []).map((slot) => {
          const currentVal = slot.provider && slot.model ? `${slot.provider}/${slot.model}` : "";
          const slotProv = slot.provider ? providerMap.get(slot.provider) : undefined;
          const hasMissingOption =
            currentVal &&
            !(snapshot?.availableModels ?? []).some((m) => `${m.provider}/${m.id}` === currentVal);
          return (
            <div
              key={slot.slot}
              data-testid={`model-slot-row-${slot.slot}`}
              className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="flex min-w-0 flex-1 items-start gap-2.5">
                {slot.configured && slot.provider ? (
                  <ProviderIcon
                    providerId={slot.provider} modelId={slot.model ?? undefined}
                    name={slotProv?.name} api={slotProv?.api} baseUrl={slotProv?.baseUrl}
                    size="sm" showBadgeFrame className="mt-0.5"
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
                    {slot.error ? (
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
                          : t("sx.models.followsSession")}
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 text-[11.5px] text-[var(--text-secondary)]">
                    {slot.error
                      ? slot.error
                      : !cwd && slot.slot !== "main"
                        ? t("sx.models.projectSlotNeedsWorkspace")
                        : getSlotDesc(slot.slot, t)}
                  </p>
                </div>
              </div>

              <div className="flex min-w-0 max-w-full shrink-0 items-center gap-1.5">
                <EquaxisSelect
                  ariaLabel={getSlotTitle(slot.slot, t)}
                  disabled={savingSlotId === slot.slot || (!cwd && slot.slot !== "main")}
                  value={currentVal}
                  onChange={(val) => void handleSlotChange(slot.slot, val)}
                  searchable
                  searchPlaceholder={t("sx.models.searchPlaceholder")}
                  emptyText={t("sx.models.emptyOption")}
                  className="w-full max-w-full sm:w-[240px]"
                  options={[
                    {
                      value: "",
                      label:
                        slot.slot === "main"
                          ? t("sx.models.selectDefaultPlaceholder")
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
                    disabled={savingSlotId === slot.slot}
                    onClick={() => void handleSlotChange(slot.slot, "")}
                    className="flex h-8 w-8 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </div>
          );
        })}

        <SettingRow
          icon={
            settings.code.fallbackProvider ? (
              <ProviderIcon
                providerId={settings.code.fallbackProvider} modelId={settings.code.fallbackModel}
                name={providerMap.get(settings.code.fallbackProvider)?.name} api={providerMap.get(settings.code.fallbackProvider)?.api}
                baseUrl={providerMap.get(settings.code.fallbackProvider)?.baseUrl} size="sm" showBadgeFrame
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
              ariaLabel="Fallback model"
              value={fallbackCombined}
              onChange={(val) => void handleFallbackModelChange(val)}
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

      {/* 2. 服务商、API Key 与自定义模型管理 */}
      <SettingSection
        title={t("sx.models.providersTitle")}
        description={t("sx.models.providersDesc")}
        action={
          <div ref={presetMenuRef} className="relative">
            <button
              type="button"
              data-testid="models-add-provider-btn"
              onClick={() => setPresetMenuOpen((v) => !v)}
              className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]"
            >
              <Plus className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
              <span>{t("sx.models.addProvider")}</span>
            </button>
            {presetMenuOpen && (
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
                    onClick={() => handleCreateFromPreset(preset)}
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
        <div className="grid grid-cols-1 divide-y divide-[var(--border-subtle)] md:grid-cols-[208px_minmax(0,1fr)] md:divide-x md:divide-y-0">
          {/* 左侧服务商筛选与列表 */}
          <div className="flex min-w-0 flex-col md:h-[560px]">
            <div className="border-b border-[var(--border-subtle)]/70 p-2">
              <div className="relative flex items-center">
                <Search className="pointer-events-none absolute left-2 h-3 w-3 text-[var(--text-muted)]" />
                <input
                  value={providerQuery}
                  onChange={(e) => setProviderQuery(e.target.value)}
                  data-testid="models-provider-filter-input"
                  placeholder={t("sx.models.filterProvidersPlaceholder")}
                  aria-label={t("sx.models.filterProvidersPlaceholder")}
                  className="h-7 w-full min-w-0 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-input)] pr-6 pl-6 text-[11.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
                />
                {providerQuery && (
                  <button
                    type="button"
                    aria-label={t("a11y.clearFilter")}
                    onClick={() => setProviderQuery("")}
                    className="absolute right-1.5 rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>
            </div>

            <div className="max-h-56 min-h-0 flex-1 space-y-0.5 overflow-y-auto p-2 md:max-h-none">
              {filteredProviders.length === 0 ? (
                <div className="px-2 py-4 text-center text-[11.5px] text-[var(--text-muted)]">
                  {t("sx.models.noMatchingProviders")}
                </div>
              ) : (
                filteredProviders.map((prov) => {
                  const active = selectedId === prov.id && !draft?.isNewCustom;
                  const isDefaultProvider = Boolean(
                    mainSlot?.configured && mainSlot.provider === prov.id
                  );
                  return (
                    <button
                      key={prov.id}
                      type="button"
                      data-testid={`provider-item-${prov.id}`}
                      onClick={() => handleSelectProvider(prov)}
                      className={`flex w-full min-w-0 items-center justify-between gap-2 rounded-md px-2 py-2 text-left transition-colors ${
                        active
                          ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                          : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-2.5">
                        <ProviderIcon
                          providerId={prov.id}
                          name={prov.name}
                          api={prov.api}
                          baseUrl={prov.baseUrl}
                          size="md"
                          showBadgeFrame
                          statusDot={
                            prov.hasApiKey ? "ok" : prov.configured ? "configured" : "idle"
                          }
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span
                              title={prov.name}
                              className="truncate text-[12px] font-medium"
                            >
                              {prov.name}
                            </span>
                            {isDefaultProvider && (
                              <span
                                data-testid={`provider-default-badge-${prov.id}`}
                                className="shrink-0 rounded bg-[var(--accent-soft)] px-1.5 py-[1px] text-[9.5px] font-semibold text-[var(--accent-primary)]"
                              >
                                {t("sx.models.defaultBadge")}
                              </span>
                            )}
                          </div>
                          <div
                            title={`${prov.id}${prov.apiKeySource ? ` · ${prov.apiKeySource}` : ""}`}
                            className="truncate font-mono text-[10px] text-[var(--text-muted)]"
                          >
                            {prov.id}
                            {prov.apiKeySource ? ` · ${prov.apiKeySource}` : ""}
                          </div>
                        </div>
                      </div>
                      {(prov.models.length > 0 || prov.builtinModelCount > 0) && (
                        <span className="tabular-nums shrink-0 rounded bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                          {prov.models.length > 0 ? prov.models.length : prov.builtinModelCount}
                        </span>
                      )}
                    </button>
                  );
                })
              )}
            </div>
          </div>

          {/* 右侧独立编辑面板 */}
          <ModelProviderEditor
            draft={draft}
            locale={locale}
            selectedProvider={selectedProvider}
            mainSlot={mainSlot}
            providerAvailableModels={providerAvailableModels}
            filteredAvailableModels={filteredAvailableModels}
            customModelIdSet={customModelIdSet}
            catalogQuery={catalogQuery}
            onCatalogQueryChange={setCatalogQuery}
            newModelId={newModelId}
            onNewModelIdChange={setNewModelId}
            showKey={showKey}
            onToggleShowKey={() => setShowKey((v) => !v)}
            savingProvider={savingProvider}
            savingSlotId={savingSlotId}
            testingConn={testingConn}
            testResult={testResult}
            onDraftChange={setDraft}
            onSetProviderAsDefault={() => void handleSetProviderAsDefault()}
            onDeleteProvider={() => void handleDeleteProvider()}
            onSlotChange={(slotId, val) => void handleSlotChange(slotId, val)}
            onTestConnection={() => void handleTestConnection()}
            onSaveProvider={() => void handleSaveProvider()}
            onImportDiscoveredModels={handleImportDiscoveredModels}
            onAddModel={handleAddModel}
          />
        </div>
      </SettingSection>

      {snapshot && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-1 font-mono text-[10.5px] text-[var(--text-muted)] break-all">
          <span>models: {snapshot.modelsJsonPath}</span>
          <span>auth: {snapshot.authJsonPath}</span>
        </div>
      )}
        </>
      )}
    </div>
  );
};
