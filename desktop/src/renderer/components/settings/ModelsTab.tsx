import { ModelReplyCheck } from "./ModelReplyCheck";
import { isLocalModelProvider } from "@shared/network-profile";
import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  Cpu,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Star,
  X
} from "lucide-react";
import type {
  DynamicReviewRule,
  ModelConnectionTestResult,
  ModelDescriptor,
  ModelEntryConfig,
  ModelProviderSummary,
  ModelsConfigSnapshot,
  ModelSlotId
} from "@shared/protocol";
import { modelDisplayName } from "../../lib/model-identity";
import { getDesktopClient } from "../../lib/client";
import { useT, type I18nKey, type TranslatorFn } from "../../lib/i18n";
import { pickRecommendedDefaultModel } from "../../lib/provider-icons";
import { useDesktopStore } from "../../store/useDesktopStore";
import { ProviderIcon } from "../ProviderIcon";
import { EquaxisSelect } from "../ui/EquaxisSelect";
import { ModelProviderEditor, providerToDraft, type ProviderDraft } from "./ModelProviderEditor";
import { SettingRow, SettingSection } from "./SettingsPrimitives";
import { ReviewRoutingEditor } from "./ReviewRoutingEditor";
import {
  NEW_PROVIDER_PRESETS,
  resolveSlotScenePreset,
  SLOT_SCENE_PRESETS,
  type ProviderPreset,
  type SlotScenePresetId
} from "./model-presets";

const ModelEvalWorkbench = React.lazy(() =>
  import("../models/ModelEvalWorkbench").then((m) => ({ default: m.ModelEvalWorkbench }))
);

const SLOT_LABEL_KEYS: Record<ModelSlotId, { titleKey: I18nKey; descKey: I18nKey }> = {
  main: { titleKey: "sx.models.slot.main.title", descKey: "sx.models.slot.main.desc" },
  dream: { titleKey: "sx.models.slot.dream.title", descKey: "sx.models.slot.dream.desc" },
  advisor: { titleKey: "sx.models.slot.advisor.title", descKey: "sx.models.slot.advisor.desc" },
  planner: { titleKey: "sx.models.slot.planner.title", descKey: "sx.models.slot.planner.desc" },
  worker: { titleKey: "sx.models.slot.worker.title", descKey: "sx.models.slot.worker.desc" },
  critic: { titleKey: "sx.models.slot.critic.title", descKey: "sx.models.slot.critic.desc" },
  challenge: { titleKey: "sx.models.slot.challenge.title", descKey: "sx.models.slot.challenge.desc" }
};

function personalReviewSlot(slot: ModelSlotId): boolean {
  return slot === "critic" || slot === "challenge";
}

function getSlotTitle(slot: ModelSlotId, t: TranslatorFn): string {
  const entry = SLOT_LABEL_KEYS[slot];
  return entry ? t(entry.titleKey) : slot;
}

function getSlotDesc(slot: ModelSlotId, t: TranslatorFn): string {
  const entry = SLOT_LABEL_KEYS[slot];
  return entry ? t(entry.descKey) : "";
}

const REASONING_MODEL_FALLBACK_RE =
  /(?:deepseek-flash|deepseek-v4|deepseek-v3\.2|deepseek-reasoner|reason|r1|o1|o3|o4|thinking|sonnet|opus|pro|gpt-5|gemini-2\.5|gemini-3|qwen3|glm-4\.5|glm-5|kimi-k)/i;
const IMAGE_INPUT_FALLBACK_RE = /vision|vl|gpt-4o|gpt-5|claude|gemini/i;

function stripModelGroupPrefix(modelId: string): { prefix: string; afterFirst: string; bareId: string } {
  const trimmed = modelId.trim();
  const firstSlash = trimmed.indexOf("/");
  if (firstSlash < 0) {
    return { prefix: "", afterFirst: trimmed, bareId: trimmed };
  }
  const lastSlash = trimmed.lastIndexOf("/");
  return {
    prefix: trimmed.slice(0, firstSlash),
    afterFirst: trimmed.slice(firstSlash + 1),
    bareId: trimmed.slice(lastSlash + 1)
  };
}

function sameModelToken(a: string, b: string): boolean {
  return a === b || a.toLowerCase() === b.toLowerCase();
}

function findBuiltinDescriptorMatch(
  modelId: string,
  providerId: string,
  availableModels: readonly ModelDescriptor[]
): ModelDescriptor | undefined {
  if (!availableModels.length) return undefined;
  const cleanId = modelId.trim();
  const cleanProvider = providerId.trim();
  const { prefix, afterFirst, bareId } = stripModelGroupPrefix(cleanId);

  const pickBest = (pred: (m: ModelDescriptor) => boolean): ModelDescriptor | undefined => {
    const matches = availableModels.filter(pred);
    if (matches.length === 0) return undefined;
    return (
      matches.find((m) => !m.isRelay && typeof m.reasoning === "boolean" && typeof m.contextWindow === "number") ??
      matches.find((m) => typeof m.reasoning === "boolean" && typeof m.contextWindow === "number") ??
      matches.find((m) => !m.isRelay && typeof m.reasoning === "boolean") ??
      matches.find((m) => typeof m.reasoning === "boolean") ??
      matches[0]
    );
  };

  if (cleanProvider) {
    const sameExact = pickBest((m) => m.provider === cleanProvider && sameModelToken(m.id, cleanId));
    if (sameExact) return sameExact;
    const sameStripped = pickBest(
      (m) =>
        m.provider === cleanProvider &&
        (sameModelToken(m.id, afterFirst) ||
          sameModelToken(m.id, bareId) ||
          sameModelToken(stripModelGroupPrefix(m.id).bareId, bareId))
    );
    if (sameStripped) return sameStripped;
  }

  if (prefix) {
    const prefixedMatch = pickBest(
      (m) => sameModelToken(m.provider, prefix) && (sameModelToken(m.id, afterFirst) || sameModelToken(m.id, bareId))
    );
    if (prefixedMatch) return prefixedMatch;
  }

  const crossExact = pickBest(
    (m) => sameModelToken(m.id, cleanId) || sameModelToken(m.id, afterFirst) || sameModelToken(m.id, bareId)
  );
  if (crossExact) return crossExact;

  return pickBest((m) => sameModelToken(stripModelGroupPrefix(m.id).bareId, bareId));
}

/**
 * 构造导入或手动添加的模型条目：优先从可用内置目录继承 `reasoning` 与 `contextWindow`，未命中时走现代推理模型兜底匹配。
 */
export function buildImportedModelEntry(
  modelId: string,
  providerId: string,
  availableModels: readonly ModelDescriptor[]
): ModelEntryConfig {
  const cleanId = modelId.trim();
  const matched = findBuiltinDescriptorMatch(cleanId, providerId, availableModels);
  const reasoning =
    typeof matched?.reasoning === "boolean"
      ? matched.reasoning
      : REASONING_MODEL_FALLBACK_RE.test(cleanId);
  const contextWindow =
    typeof matched?.contextWindow === "number" && matched.contextWindow > 0
      ? Math.round(matched.contextWindow)
      : undefined;
  return {
    id: cleanId,
    name: cleanId,
    reasoning,
    input: IMAGE_INPUT_FALLBACK_RE.test(cleanId) ? ["text", "image"] : ["text"],
    ...(contextWindow ? { contextWindow } : {})
  };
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
  const [editScope, setEditScope] = useState<{ cwd: string; target: "project" | "user" } | null>(null);
  const projectOverrides = snapshot?.mainSource === "project" || snapshot?.mainSource === "magpie";
  const mainScope = cwd && editScope?.cwd === cwd ? editScope.target : cwd && projectOverrides ? "project" : "user";
  const [subTab, setSubTab] = useState<"config" | "eval">("config");
  const [loading, setLoading] = useState(false);
  const [applyingPresetId, setApplyingPresetId] = useState<SlotScenePresetId | null>(null);
  const [advancedSlotsExpanded, setAdvancedSlotsExpanded] = useState<boolean | null>(null);
  const [previewId, setPreviewId] = useState<SlotScenePresetId | null>(null);
  const activeModel = useDesktopStore((state) => state.activeModel);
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
        const res = await api.modelsConfigGet({ cwd: cwd || "" });
        if (loadSeqRef.current !== seq) return;
        setSnapshot(res);
        const currentSelectedId = selectedIdRef.current;
        const targetId =
          (preferredProviderId && res.providers.some((p) => p.id === preferredProviderId)
            ? preferredProviderId
            : null) ??
          (res.providers.some((p) => p.id === currentSelectedId) ? currentSelectedId : null) ??
          res.slots.find(slot => slot.slot === "main" && res.providers.some(p => p.id === slot.provider))?.provider ??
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

  const activeRoute = snapshot?.availableModels.find(m =>
    m.provider === activeModel?.provider && m.id === activeModel.id);
  const mainRoute = mainSlot?.provider && mainSlot?.model
    ? snapshot?.availableModels.find(m => m.provider === mainSlot.provider && m.id === mainSlot.model)
    : undefined;
  const canVerify = settings.system.networkProfile !== "offline" ||
    Boolean(activeRoute?.baseUrl && isLocalModelProvider(activeRoute));
  const separateUser = mainScope === "user" && projectOverrides;
  const inherits = mainScope === "project" && snapshot?.mainSource !== "project";
  const personal = separateUser ? snapshot?.personalMain : undefined;
  const editableMain = mainSlot && (separateUser || inherits) ? {
    ...mainSlot, configured: Boolean(personal), provider: personal?.provider ?? null,
    model: personal?.model ?? null, resolved: personal ? personal.provider + "/" + personal.model : null,
    error: null
  } : mainSlot;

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
        label: m.provider === "magpie" && m.id.startsWith("auto/") ? modelDisplayName(m)
          : m.name && m.name !== m.id ? `${m.name} (${m.id})` : m.id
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

  const handleSlotChange = async (slotId: ModelSlotId, combinedValue: string, reviewRule?: DynamicReviewRule | null) => {
    if (savingSlotId || applyingPresetId || (!cwd && slotId !== "main" && !personalReviewSlot(slotId))) return;
    setPreviewId(null);
    const scope = slotId === "main" ? mainScope : personalReviewSlot(slotId) ? "user" : "project";
    setSavingSlotId(slotId);
    setErrorMsg(null);
    try {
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
      const latest = await api.modelsSlotUpdate(cwd
        ? { cwd, slotId: "main", scope: "project", preset: resolved.assignments }
        : { cwd: "", ...resolved.assignments[0] });
      if (resolved.assignments.some(item => !latest.slots.some(slot =>
        slot.slot === item.slotId && slot.provider === item.provider && slot.model === item.model
      ))) throw new Error(t("sx.models.notSwitched"));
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

  const preview = previewId && snapshot ? resolveSlotScenePreset(previewId, snapshot.availableModels, {
    hasWorkspace: Boolean(cwd), currentMain: mainSlot?.resolved ?? undefined
  }) : null;
  const source = snapshot?.mainSource === "project" ? t("sx.models.project")
    : snapshot?.mainSource === "magpie" ? "Magpie" : t("sx.models.user");
  const configuredCount = snapshot?.providers.filter(p => p.configured).length ?? 0;
  const showAssignments = configuredCount > 0 || snapshot?.slots.some(slot => slot.configured || slot.reviewRule);
  const pending = Boolean(savingSlotId || applyingPresetId || savingProvider || loading);
  return (
    <div id="model-slots" className="scroll-mt-20 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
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

        <button type="button" onClick={selectProviderPanel} data-testid="jump-providers"
          className="inline-flex items-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium text-[var(--accent-primary)] hover:bg-[var(--accent-soft)]">
          {t("sx.models.toProviders")} <ChevronRight className="h-3.5 w-3.5" />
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

      <div className="grid grid-cols-1 gap-3 rounded-xl border border-[var(--border-subtle)] bg-gradient-to-r from-[var(--accent-soft)]/55 to-[var(--bg-surface)] p-4 @lg:grid-cols-2">
        {[
          {
            label: t("sx.models.active"),
            value: activeModel ? activeModel.provider + "/" + activeModel.id : null,
            providerId: activeModel?.provider ?? null,
            modelId: activeModel?.id ?? null,
            modelName: activeRoute?.name,
            api: activeRoute?.api,
            baseUrl: activeRoute?.baseUrl
          },
          {
            label: source,
            value: mainSlot?.resolved ?? null,
            providerId: mainSlot?.provider ?? null,
            modelId: mainSlot?.model ?? null,
            modelName: mainRoute?.name,
            api: mainRoute?.api,
            baseUrl: mainRoute?.baseUrl
          }
        ].map((item) => {
          const prov = item.providerId ? providerMap.get(item.providerId) : undefined;
          return (
            <div key={item.label} className="min-w-0">
              <div className="mb-1 text-[11px] font-medium text-[var(--text-secondary)]">{item.label}</div>
              <div className="flex min-w-0 items-center gap-1.5">
                {item.providerId && (
                  <ProviderIcon
                    providerId={item.providerId}
                    name={prov?.name}
                    api={item.api ?? prov?.api}
                    baseUrl={item.baseUrl ?? prov?.baseUrl}
                    modelId={item.modelId ?? undefined}
                    modelName={item.modelName}
                    size="xs"
                    showBadgeFrame
                  />
                )}
                <div className="min-w-0 truncate font-mono text-xs font-semibold text-[var(--text-primary)]" title={item.value ?? undefined}>
                  {item.value || t("sx.models.noMain")}
                </div>
              </div>
            </div>
          );
        })}
        {activeRoute && !canVerify && (
          <div data-testid="model-reply-offline" role="status" className="col-span-full border-t border-[var(--border-subtle)] pt-2 text-xs text-[var(--text-secondary)]">
            {t("sx.live.probeOffline")}
          </div>
        )}
        {activeModel && activeRoute && canVerify && (
          <ModelReplyCheck key={JSON.stringify([cwd, activeModel.provider, activeModel.id])}
            cwd={cwd || ""} provider={activeModel.provider} model={activeModel.id} />
        )}
        {!configuredCount && !loading && (
          <button type="button" onClick={selectProviderPanel} className="col-span-full text-left text-xs text-[var(--accent-primary)]">
            {t("sx.models.presetNoModel")} →
          </button>
        )}
      </div>
      {/* Credentials come first when there are no models to assign. */}
      {showAssignments && <SettingSection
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
                onClick={() => { setErrorMsg(null); setPreviewId(previewId === preset.id ? null : preset.id); }}
                className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--accent-primary)]/50 hover:bg-[var(--accent-soft)]/40 hover:text-[var(--text-primary)] disabled:opacity-50"
              >
                {t(preset.titleKey)}
              </button>
            ))}
          </div>
        </div>
        {preview && previewId && (
          <div className="space-y-2 border-b border-[var(--border-subtle)] bg-[var(--accent-soft)]/30 p-4 text-xs" data-testid="preset-preview" aria-live="polite">
            {preview.assignments.length ? (
              <>
                <p className="text-[var(--text-secondary)]">{t(SLOT_SCENE_PRESETS.find(p => p.id === previewId)!.descKey)}</p>
                {preview.assignments.map(a => (
                  <div key={a.slotId} className="flex items-center justify-between gap-3">
                    <span className="shrink-0">{getSlotTitle(a.slotId, t)}</span>
                    <code className="truncate" title={a.provider + "/" + a.model}>{a.provider}/{a.model}</code>
                  </div>
                ))}
                <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
                  <span className="mr-auto text-[var(--text-muted)]">{cwd ? t("sx.models.scopeHelp") : t("sx.models.user")}</span>
                  <button type="button" onClick={() => setPreviewId(null)} className="rounded-md px-3 py-1.5 hover:bg-[var(--bg-hover)]">{t("sx.models.back")}</button>
                  <button type="button" disabled={pending} data-testid="confirm-model-preset" onClick={() => void handleApplySlotPreset(previewId)}
                    className="rounded-md bg-[var(--accent-primary)] px-3 py-1.5 font-semibold text-[var(--bg-canvas)]">{t("sx.models.apply")}</button>
                </div>
              </>
            ) : <button type="button" onClick={selectProviderPanel} className="text-left text-[var(--accent-primary)]">{t(preview.reasonKey ?? "sx.models.presetNoModel")} →</button>}
          </div>
        )}
        {(() => {
          const allSlots = snapshot?.slots ?? [];
          const hasConfiguredSecondary = allSlots.some((s) => s.slot !== "main" && (s.configured || s.reviewRule?.enabled));
          const showAdvancedSlots =
            advancedSlotsExpanded !== null ? advancedSlotsExpanded : hasConfiguredSecondary;
          const visibleSlots = allSlots.filter((s) => s.slot === "main" || showAdvancedSlots);
          const hasSecondarySlots = allSlots.some((s) => s.slot !== "main");
          return (
            <>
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
                    {isMain && cwd && (
                      <div role="group" aria-label={t("sx.models.writeScope")} className="inline-flex gap-0.5 rounded-md bg-[var(--bg-chrome)] p-0.5">
                        {(["project", "user"] as const).map(target => (
                          <button key={target} type="button" data-testid={"model-scope-" + target}
                            aria-pressed={mainScope === target} disabled={pending}
                            onClick={() => setEditScope({ cwd, target })}
                            className={"rounded px-2 py-1 text-[11px] transition-colors " + (mainScope === target
                              ? "bg-[var(--bg-elevated)] font-medium text-[var(--accent-primary)]"
                              : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]")}>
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
                          : dynamic ? t("sx.models.rule.title")
                          : t("sx.models.followsSession")}
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 text-[11.5px] text-[var(--text-secondary)]">
                    {slot.error
                      ? slot.error
                      : needsProject
                        ? t("sx.models.projectSlotNeedsWorkspace")
                        : isMain && separateUser ? t("sx.models.maskedUser")
                        : isMain && cwd ? (mainScope === "project" ? t("sx.models.editProject") : t("sx.models.editUser"))
                        : dynamic ? t("sx.models.rule.active")
                        : getSlotDesc(slot.slot, t)}
                  </p>
                </div>
              </div>

              <div className="flex min-w-0 max-w-full shrink-0 items-center gap-1.5">
                <EquaxisSelect
                  ariaLabel={getSlotTitle(slot.slot, t)}
                  disabled={pending || needsProject}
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
                        isMain && mainScope === "project" ? t("sx.models.inherit")
                        : slot.slot === "main"
                          ? t("sx.models.selectDefaultPlaceholder")
                          : dynamic ? t("sx.models.rule.conditional")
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
                    onClick={() => void handleSlotChange(slot.slot, "")}
                    className="flex h-8 w-8 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </div>
            {personalReviewSlot(slot.slot) && (
              <ReviewRoutingEditor
                key={JSON.stringify([slot.resolved,slot.reviewRule])}
                slot={slot} title={getSlotTitle(slot.slot,t)} t={t} pending={pending}
                groups={availableOptionsByProvider.map(([label, options]) => ({ label, options }))}
                onSave={rule => void handleSlotChange(slot.slot, "", rule)}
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
                    onClick={() => setAdvancedSlotsExpanded(!showAdvancedSlots)}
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
            </>
          );
        })()}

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
              ariaLabel={t("sx.models.fallbackTargetTitle")}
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
      </SettingSection>}

      <div ref={providerAnchor} id="model-providers" className="flex scroll-mt-20 items-center justify-between text-xs text-[var(--text-muted)]">
        {t("sx.models.connectedCount", { count: configuredCount })}
        {showAssignments && <button type="button" className="text-[var(--accent-primary)]" onClick={() => providerAnchor.current?.parentElement?.scrollIntoView({block:"start"})}>↑ {t("sx.models.toSlots")}</button>}
      </div>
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
        <div className="grid grid-cols-1 divide-y divide-[var(--border-subtle)] @[600px]:grid-cols-[190px_minmax(0,1fr)] @[600px]:divide-x @[600px]:divide-y-0">
          {/* 左侧服务商筛选与列表 */}
          <div className="flex min-w-0 flex-col max-h-[200px] @[600px]:max-h-none @[600px]:h-[560px]">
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
                    editableMain?.configured && editableMain.provider === prov.id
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
            mainSlot={editableMain}
            mainScope={mainScope}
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
