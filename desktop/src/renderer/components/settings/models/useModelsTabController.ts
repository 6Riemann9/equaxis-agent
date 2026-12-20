import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isLocalModelProvider } from "@shared/network-profile";
import type {
  DynamicReviewRule,
  ModelConnectionTestResult,
  ModelEntryConfig,
  ModelProviderSummary,
  ModelsConfigSnapshot,
  ModelSlotId
} from "@shared/protocol";
import { getDesktopClient } from "../../../lib/client";
import { useT } from "../../../lib/i18n";
import { pickRecommendedDefaultModel } from "../../../lib/provider-icons";
import { useDesktopStore } from "../../../store/useDesktopStore";
import { providerToDraft, type ProviderDraft } from "../ModelProviderEditor";
import {
  resolveSlotScenePreset,
  SLOT_SCENE_PRESETS,
  type ProviderPreset,
  type SlotScenePresetId
} from "../model-presets";
import {
  buildAvailableOptionsByProvider,
  buildImportedModelEntry,
  buildPresetProviderDraft,
  collectTrimmedHeaders,
  filterProvidersList,
  personalReviewSlot,
  resolveNextProviderId
} from "./models-tab-helpers";

export function useModelsTabController() {
  const cwd = useDesktopStore((s) => s.cwd);
  const settings = useDesktopStore((s) => s.settings);
  const updateSettings = useDesktopStore((s) => s.updateSettings);
  const refreshModels = useDesktopStore((s) => s.refreshModels);
  const syncProjectDefaultModel = useDesktopStore((s) => s.syncProjectDefaultModel);
  const activeModel = useDesktopStore((state) => state.activeModel);
  const locale = settings.appearance.locale;
  const t = useT(locale);

  const [snapshot, setSnapshot] = useState<ModelsConfigSnapshot | null>(null);
  const [editScope, setEditScope] = useState<{ cwd: string; target: "project" | "user" } | null>(null);
  const projectOverrides = snapshot?.mainSource === "project" || snapshot?.mainSource === "magpie";
  const mainScope = cwd && editScope?.cwd === cwd ? editScope.target : cwd && projectOverrides ? "project" : "user";
  const [subTab, setSubTab] = useState<"config" | "eval">("config");
  const [loading, setLoading] = useState(false);
  const [applyingPresetId, setApplyingPresetId] = useState<SlotScenePresetId | null>(null);
  const [advancedSlotsExpanded, setAdvancedSlotsExpanded] = useState<boolean | null>(null);
  const [previewId, setPreviewId] = useState<SlotScenePresetId | null>(null);
  const providerAnchor = useRef<HTMLDivElement>(null);

  const selectProviderPanel = () => {
    setSubTab("config");
    requestAnimationFrame(() => providerAnchor.current?.scrollIntoView({ block: "start" }));
  };

  const [selectedId, setSelectedId] = useState<string>("");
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
        const res = await getDesktopClient().modelsConfigGet({ cwd: cwd || "" });
        if (loadSeqRef.current !== seq) return;
        setSnapshot(res);
        const targetId = resolveNextProviderId(
          res.providers,
          res.slots,
          preferredProviderId,
          selectedIdRef.current
        );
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
    [cwd]
  );

  useEffect(() => {
    setPreviewId(null);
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

  const activeRoute = snapshot?.availableModels.find(
    (m) => m.provider === activeModel?.provider && m.id === activeModel.id
  );
  const mainRoute =
    mainSlot?.provider && mainSlot?.model
      ? snapshot?.availableModels.find((m) => m.provider === mainSlot.provider && m.id === mainSlot.model)
      : undefined;
  const canVerify =
    settings.system.networkProfile !== "offline" ||
    Boolean(activeRoute?.baseUrl && isLocalModelProvider(activeRoute));
  const separateUser = mainScope === "user" && projectOverrides;
  const inherits = mainScope === "project" && snapshot?.mainSource !== "project";
  const personal = separateUser ? snapshot?.personalMain : undefined;
  const editableMain =
    mainSlot && (separateUser || inherits)
      ? {
          ...mainSlot,
          configured: Boolean(personal),
          provider: personal?.provider ?? null,
          model: personal?.model ?? null,
          resolved: personal ? `${personal.provider}/${personal.model}` : null,
          error: null
        }
      : mainSlot;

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

  const filteredProviders = useMemo(
    () => filterProvidersList(snapshot?.providers ?? [], providerQuery),
    [snapshot?.providers, providerQuery]
  );

  const availableOptionsByProvider = useMemo(
    () => buildAvailableOptionsByProvider(snapshot?.availableModels ?? []),
    [snapshot?.availableModels]
  );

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
    if (preset.id === "ollama" && existingIds.has("ollama")) {
      const existingOllama = snapshot?.providers.find((p) => p.id === "ollama");
      if (existingOllama) {
        handleSelectProvider(existingOllama);
        return;
      }
    }
    const nextDraft = buildPresetProviderDraft(preset, existingIds);
    setSelectedId(nextDraft.id);
    selectedIdRef.current = nextDraft.id;
    setDraft(nextDraft);
    setCatalogQuery("");
    setTestResult(null);
    setErrorMsg(null);
    setPresetMenuOpen(false);
  };

  const handleSlotChange = async (
    slotId: ModelSlotId,
    combinedValue: string,
    reviewRule?: DynamicReviewRule | null
  ) => {
    if (savingSlotId || applyingPresetId || (!cwd && slotId !== "main" && !personalReviewSlot(slotId))) return;
    setPreviewId(null);
    const scope = slotId === "main" ? mainScope : personalReviewSlot(slotId) ? "user" : "project";
    setSavingSlotId(slotId);
    setErrorMsg(null);
    try {
      const api = getDesktopClient();
      let next: ModelsConfigSnapshot;
      if (reviewRule !== undefined) {
        next = await api.modelsSlotUpdate({ cwd: cwd || "", slotId, scope: "user", reviewRule });
      } else if (!combinedValue) {
        next = await api.modelsSlotUpdate({ cwd: cwd || "", slotId, scope, clear: true });
      } else {
        const slashIdx = combinedValue.indexOf("/");
        const provider = combinedValue.slice(0, slashIdx);
        const model = combinedValue.slice(slashIdx + 1);
        next = await api.modelsSlotUpdate({ cwd: cwd || "", slotId, scope, provider, model });
      }
      setSnapshot(next);
      await refreshModels();
      if (slotId === "main") {
        if (scope === "user" && (next.mainSource === "project" || next.mainSource === "magpie")) {
          showToast(t("sx.models.personalSaved"));
          return;
        }
        const updatedMainSlot = next.slots.find((s) => s.slot === "main");
        if (combinedValue && updatedMainSlot?.resolved !== combinedValue) {
          setErrorMsg(t("sx.models.notSwitched"));
          return;
        }
        if (updatedMainSlot?.configured && updatedMainSlot.provider && updatedMainSlot.model) {
          await syncProjectDefaultModel(
            { provider: updatedMainSlot.provider, id: updatedMainSlot.model },
            { applyToActive: true }
          );
          const selected = useDesktopStore.getState().activeModel;
          if (selected?.provider !== updatedMainSlot.provider || selected.id !== updatedMainSlot.model) {
            setErrorMsg(t("sx.models.notSwitched"));
            return;
          }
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

  const handleSetProviderAsDefault = async () => {
    if (!draft || providerAvailableModels.length === 0 || savingSlotId) return;
    const recommended = pickRecommendedDefaultModel(draft.id, providerAvailableModels);
    if (!recommended) return;
    await handleSlotChange("main", `${draft.id}/${recommended}`);
  };

  const handleApplySlotPreset = async (presetId: SlotScenePresetId) => {
    if (!snapshot || applyingPresetId || savingSlotId) return;
    setPreviewId(null);
    const currentMainSlot = snapshot.slots.find((s) => s.slot === "main");
    const currentMain =
      currentMainSlot?.provider && currentMainSlot?.model
        ? `${currentMainSlot.provider}/${currentMainSlot.model}`
        : undefined;
    const resolved = resolveSlotScenePreset(presetId, snapshot.availableModels ?? [], {
      hasWorkspace: Boolean(cwd),
      currentMain
    });
    if (resolved.assignments.length === 0) {
      setErrorMsg(t(resolved.reasonKey ?? "sx.models.presetNoModel"));
      return;
    }
    setApplyingPresetId(presetId);
    setErrorMsg(null);
    try {
      const latest = await getDesktopClient().modelsSlotUpdate(
        cwd
          ? { cwd, slotId: "main", scope: "project", preset: resolved.assignments }
          : { cwd: "", ...resolved.assignments[0] }
      );
      if (
        resolved.assignments.some(
          (item) =>
            !latest.slots.some(
              (slot) => slot.slot === item.slotId && slot.provider === item.provider && slot.model === item.model
            )
        )
      ) {
        throw new Error(t("sx.models.notSwitched"));
      }
      setSnapshot(latest);
      setEditScope(null);
      await refreshModels();
      const updatedMain = latest.slots.find((s) => s.slot === "main");
      if (updatedMain?.configured && updatedMain.provider && updatedMain.model) {
        await syncProjectDefaultModel(
          { provider: updatedMain.provider, id: updatedMain.model },
          { applyToActive: true }
        );
        const selected = useDesktopStore.getState().activeModel;
        if (selected?.provider !== updatedMain.provider || selected.id !== updatedMain.model) {
          setErrorMsg(t("sx.models.notSwitched"));
          return;
        }
      }
      if (resolved.assignments.length > 1) {
        setAdvancedSlotsExpanded(true);
      }
      const meta = SLOT_SCENE_PRESETS.find((p) => p.id === presetId);
      showToast(
        t("sx.models.toastPresetApplied", {
          preset: meta ? t(meta.titleKey) : presetId,
          count: resolved.assignments.length
        })
      );
    } catch (err) {
      await loadSnapshot();
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setApplyingPresetId(null);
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
    const headersObj = collectTrimmedHeaders(draft.headers);
    try {
      const next = await getDesktopClient().modelsProviderUpsert({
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
      const next = await getDesktopClient().modelsProviderDelete({ cwd: cwd || "", providerId: draft.id });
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
    const headersObj = collectTrimmedHeaders(draft.headers);
    try {
      const result = await getDesktopClient().modelsProviderTest({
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
    const available = snapshot?.availableModels ?? [];
    const additions: ModelEntryConfig[] = [];
    for (const id of testResult.discoveredModels) {
      if (!existingIds.has(id)) {
        additions.push(buildImportedModelEntry(id, draft.id, available));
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
        buildImportedModelEntry(cleanId, draft.id, snapshot?.availableModels ?? [])
      ]
    });
    setNewModelId("");
  };

  const fallbackCombined =
    settings.code.fallbackProvider && settings.code.fallbackModel
      ? `${settings.code.fallbackProvider}/${settings.code.fallbackModel}`
      : "";

  const preview =
    previewId && snapshot
      ? resolveSlotScenePreset(previewId, snapshot.availableModels, {
          hasWorkspace: Boolean(cwd),
          currentMain: mainSlot?.resolved ?? undefined
        })
      : null;
  const source =
    snapshot?.mainSource === "project"
      ? t("sx.models.project")
      : snapshot?.mainSource === "magpie"
        ? "Magpie"
        : t("sx.models.user");
  const configuredCount = snapshot?.providers.filter((p) => p.configured).length ?? 0;
  const showAssignments =
    configuredCount > 0 || snapshot?.slots.some((slot) => slot.configured || slot.reviewRule);
  const pending = Boolean(savingSlotId || applyingPresetId || savingProvider || loading);

  return {
    cwd,
    settings,
    locale,
    t,
    snapshot,
    mainScope,
    setEditScope,
    subTab,
    setSubTab,
    loading,
    advancedSlotsExpanded,
    setAdvancedSlotsExpanded,
    previewId,
    setPreviewId,
    activeModel,
    providerAnchor,
    selectProviderPanel,
    selectedId,
    draft,
    setDraft,
    showKey,
    setShowKey,
    presetMenuOpen,
    setPresetMenuOpen,
    presetMenuRef,
    newModelId,
    setNewModelId,
    providerQuery,
    setProviderQuery,
    catalogQuery,
    setCatalogQuery,
    savingProvider,
    savingSlotId,
    testingConn,
    testResult,
    errorMsg,
    setErrorMsg,
    savedToast,
    loadSnapshot,
    selectedProvider,
    mainSlot,
    activeRoute,
    mainRoute,
    canVerify,
    separateUser,
    editableMain,
    providerMap,
    providerAvailableModels,
    filteredAvailableModels,
    customModelIdSet,
    filteredProviders,
    availableOptionsByProvider,
    fallbackCombined,
    preview,
    source,
    configuredCount,
    showAssignments,
    pending,
    handleSelectProvider,
    handleCreateFromPreset,
    handleSetProviderAsDefault,
    handleSlotChange,
    handleApplySlotPreset,
    handleFallbackModelChange,
    handleSaveProvider,
    handleDeleteProvider,
    handleTestConnection,
    handleImportDiscoveredModels,
    handleAddModel
  };
}
