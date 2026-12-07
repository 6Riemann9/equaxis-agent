import React, { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  Check,
  Cpu,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Star,
  Trash2,
  Wifi,
  X
} from "lucide-react";
import type {
  ModelApiProtocol,
  ModelConnectionTestResult,
  ModelEntryConfig,
  ModelProviderSummary,
  ModelsConfigSnapshot,
  ModelSlotId
} from "@shared/protocol";
import { getDesktopClient } from "../../lib/client";
import { translate } from "../../lib/i18n";
import { pickRecommendedDefaultModel } from "../../lib/provider-icons";
import { useDesktopStore } from "../../store/useDesktopStore";
import { ProviderIcon } from "../ProviderIcon";
import { EquaxisSelect } from "../ui/EquaxisSelect";
import { SelectControl, SettingRow, SettingSection, ToggleSwitch } from "./SettingsPrimitives";
import { API_PROTOCOLS, NEW_PROVIDER_PRESETS, type ProviderPreset } from "./model-presets";

const ModelEvalWorkbench = React.lazy(() =>
  import("../models/ModelEvalWorkbench").then((m) => ({ default: m.ModelEvalWorkbench }))
);

interface ProviderDraft {
  id: string;
  isNewCustom: boolean;
  name: string;
  api: ModelApiProtocol | string;
  baseUrl: string;
  apiKeyInput: string;
  clearApiKey: boolean;
  headers: Array<{ key: string; value: string }>;
  models: ModelEntryConfig[];
}

function providerToDraft(provider: ModelProviderSummary): ProviderDraft {
  return {
    id: provider.id,
    isNewCustom: false,
    name: provider.name,
    api: provider.api || "openai-completions",
    baseUrl: provider.baseUrl || provider.defaultBaseUrl || "",
    apiKeyInput: "",
    clearApiKey: false,
    headers: Object.entries(provider.headers ?? {}).map(([key, value]) => ({ key, value })),
    models: (provider.models ?? []).map((m) => ({
      id: m.id,
      name: m.name,
      reasoning: Boolean(m.reasoning),
      input: m.input?.length ? [...m.input] : ["text"],
      contextWindow: m.contextWindow,
      maxTokens: m.maxTokens
    }))
  };
}

const SLOT_LABELS: Record<ModelSlotId, { zh: string; en: string; zhDesc: string; enDesc: string }> = {
  main: { zh: "主默认模型 (main)", en: "Main model (session default)", zhDesc: "新会话启动时的默认模型，默认写入用户级 ~/.pi/agent/settings.json（不污染项目仓库；项目级独立覆盖可在项目配置页设置）", enDesc: "Default model for new sessions, saved to user-level ~/.pi/agent/settings.json (keeps project repos clean; set per-project overrides in Project settings)" },
  dream: { zh: "记忆整理模型 (dream)", en: "Dream consolidation", zhDesc: "从历史会话提炼持久化记忆，留空则跟随当前会话主模型 (.pi/equaxis.json)", enDesc: "Extracts durable memories; falls back to session model (.pi/equaxis.json)" },
  advisor: { zh: "高危决策建议 (advisor)", en: "Recommendation advisor", zhDesc: "辅助高风险决策建议，留空则跟随当前会话主模型 (.pi/equaxis.json)", enDesc: "High-risk decision advisor; falls back to session model (.pi/equaxis.json)" },
  planner: { zh: "架构规划模型 (planner)", en: "Architecture planner", zhDesc: "Plan Mode 与复杂任务拆解模型，留空则跟随当前会话主模型 (.pi/equaxis.json)", enDesc: "Plan Mode and complex decomposition model; falls back to session model (.pi/equaxis.json)" },
  worker: { zh: "Swarm 执行模型 (worker)", en: "Swarm worker", zhDesc: "Swarm 协同子智能体默认模型，留空则跟随当前会话主模型 (.pi/equaxis.json)", enDesc: "Default model for Swarm worker agents; falls back to session model (.pi/equaxis.json)" }
};

function getSlotTitle(slot: ModelSlotId, isZh: boolean): string {
  const entry = SLOT_LABELS[slot];
  return entry ? (isZh ? entry.zh : entry.en) : slot;
}

function getSlotDesc(slot: ModelSlotId, isZh: boolean): string {
  const entry = SLOT_LABELS[slot];
  return entry ? (isZh ? entry.zhDesc : entry.enDesc) : "";
}

export const ModelsTab: React.FC = () => {
  const cwd = useDesktopStore((s) => s.cwd);
  const settings = useDesktopStore((s) => s.settings);
  const updateSettings = useDesktopStore((s) => s.updateSettings);
  const refreshModels = useDesktopStore((s) => s.refreshModels);
  const syncProjectDefaultModel = useDesktopStore((s) => s.syncProjectDefaultModel);
  const locale = settings.appearance.locale;
  const isZh = locale === "zh";
  const api = getDesktopClient();

  const [snapshot, setSnapshot] = useState<ModelsConfigSnapshot | null>(null);
  const [subTab, setSubTab] = useState<"config" | "eval">("config");
  const [loading, setLoading] = useState(false);
  const [selectedId, setSelectedId] = useState<string>("deepseek");
  const [draft, setDraft] = useState<ProviderDraft | null>(null);
  const [showKey, setShowKey] = useState(false);
  const [presetMenuOpen, setPresetMenuOpen] = useState(false);

  const [newModelId, setNewModelId] = useState("");
  const [catalogQuery, setCatalogQuery] = useState("");
  const [savingProvider, setSavingProvider] = useState(false);
  const [savingSlotId, setSavingSlotId] = useState<ModelSlotId | null>(null);
  const [testingConn, setTestingConn] = useState(false);
  const [testResult, setTestResult] = useState<ModelConnectionTestResult | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [savedToast, setSavedToast] = useState<string | null>(null);

  const showToast = (text: string) => {
    setSavedToast(text);
    window.setTimeout(() => setSavedToast(null), 1800);
  };

  const loadSnapshot = useCallback(
    async (preferredProviderId?: string) => {
      if (!cwd) return;
      setLoading(true);
      setErrorMsg(null);
      try {
        const res = await api.modelsConfigGet({ cwd });
        setSnapshot(res);
        const targetId =
          (preferredProviderId && res.providers.some((p) => p.id === preferredProviderId)
            ? preferredProviderId
            : null) ??
          (res.providers.some((p) => p.id === selectedId) ? selectedId : null) ??
          res.providers[0]?.id ??
          "";
        if (targetId) {
          setSelectedId(targetId);
          const match = res.providers.find((p) => p.id === targetId);
          if (match) {
            setDraft(providerToDraft(match));
          }
        }
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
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
    if (!cwd || savingSlotId) return;
    setSavingSlotId(slotId);
    setErrorMsg(null);
    try {
      let next: ModelsConfigSnapshot;
      if (!combinedValue) {
        next = await api.modelsSlotUpdate({ cwd, slotId, clear: true });
      } else {
        const slashIdx = combinedValue.indexOf("/");
        const provider = combinedValue.slice(0, slashIdx);
        const model = combinedValue.slice(slashIdx + 1);
        next = await api.modelsSlotUpdate({ cwd, slotId, provider, model });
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
          ? isZh
            ? "默认模型已更新并同步到当前会话"
            : "Default model updated & applied"
          : isZh
            ? "槽位已更新"
            : "Slot updated"
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingSlotId(null);
    }
  };

  const handleFallbackModelChange = async (combinedValue: string) => {
    if (!combinedValue) {
      await updateSettings({ code: { fallbackProvider: "", fallbackModel: "" } });
      return;
    }
    const slashIdx = combinedValue.indexOf("/");
    const fallbackProvider = combinedValue.slice(0, slashIdx);
    const fallbackModel = combinedValue.slice(slashIdx + 1);
    await updateSettings({ code: { fallbackProvider, fallbackModel } });
    if (snapshot) {
      setSnapshot({ ...snapshot, fallbackProvider, fallbackModel });
    }
    showToast(isZh ? "备用模型已保存" : "Fallback saved");
  };

  const handleSaveProvider = async () => {
    if (!cwd || !draft || savingProvider) return;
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
        cwd,
        provider: {
          id: draft.id.trim(),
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
      const updatedId = draft.id.trim();
      setSelectedId(updatedId);
      const refreshedProvider = next.providers.find((p) => p.id === updatedId);
      if (refreshedProvider) {
        setDraft(providerToDraft(refreshedProvider));
      }
      await refreshModels();
      showToast(isZh ? "服务商配置已保存" : "Provider saved");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingProvider(false);
    }
  };

  const handleDeleteProvider = async () => {
    if (!cwd || !draft || savingProvider) return;
    setSavingProvider(true);
    setErrorMsg(null);
    try {
      const next = await api.modelsProviderDelete({ cwd, providerId: draft.id });
      setSnapshot(next);
      const nextSelected =
        next.providers.find((p) => p.id === draft.id) ?? next.providers[0] ?? null;
      if (nextSelected) {
        setSelectedId(nextSelected.id);
        setDraft(providerToDraft(nextSelected));
      } else {
        setDraft(null);
      }
      setTestResult(null);
      await refreshModels();
      showToast(isZh ? "已清理自定义配置与凭据" : "Provider config removed");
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
    showToast(
      isZh ? `已添加 ${additions.length} 个发现的模型（请点击保存）` : `Added ${additions.length} models`
    );
  };

  const handleAddModel = () => {
    if (!draft) return;
    const cleanId = newModelId.trim();
    if (!cleanId) return;
    if (draft.models.some((m) => m.id === cleanId)) {
      setErrorMsg(isZh ? `模型 "${cleanId}" 已存在` : `Model "${cleanId}" already exists`);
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
          {translate(locale, "evalBench.subTabConfig")}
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
          {translate(locale, "evalBench.subTabEval")}
        </button>
      </div>

      {subTab === "eval" ? (
        <Suspense
          fallback={
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 p-6 text-center text-[12px] text-[var(--text-muted)]">
              {translate(locale, "evalBench.loadingWorkbench")}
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
            aria-label={translate(locale, "a11y.dismissError")}
            onClick={() => setErrorMsg(null)}
            className="rounded p-0.5 hover:bg-[var(--bg-hover)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* 1. 模型槽位与备用模型 */}
      <SettingSection
        title={isZh ? "功能模型槽位" : "Model slots"}
        description={
          isZh
            ? "绑定主会话、记忆整理与决策建议默认使用的模型，直接同步到 Equaxis 配置层"
            : "Bind default models per runtime role (main, dream consolidation, advisor)"
        }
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
              <span>{isZh ? "刷新" : "Refresh"}</span>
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
                      {getSlotTitle(slot.slot, isZh)}
                    </span>
                    {slot.error ? (
                      <span className="rounded-md bg-[var(--status-danger-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--status-danger)]">
                        {isZh ? "校验失败" : "Invalid"}
                      </span>
                    ) : slot.configured ? (
                      <span className="inline-flex items-center gap-1 rounded-md bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--accent-primary)]">
                        {slot.slot === "main" && <Star className="h-2.5 w-2.5 fill-current" />}
                        <span>{slot.resolved}</span>
                      </span>
                    ) : (
                      <span className="rounded-md bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                        {slot.slot === "main"
                          ? isZh
                            ? "未显式指定"
                            : "Unset"
                          : isZh
                            ? "跟随会话主模型"
                            : "Follows session model"}
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 text-[11.5px] text-[var(--text-secondary)]">
                    {slot.error ? slot.error : getSlotDesc(slot.slot, isZh)}
                  </p>
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <EquaxisSelect
                  ariaLabel={getSlotTitle(slot.slot, isZh)}
                  disabled={savingSlotId === slot.slot}
                  value={currentVal}
                  onChange={(val) => void handleSlotChange(slot.slot, val)}
                  searchable
                  searchPlaceholder={isZh ? "搜索模型或服务商..." : "Search model or provider..."}
                  emptyText={isZh ? "未找到匹配模型" : "No matching model"}
                  className="w-[232px]"
                  options={[
                    {
                      value: "",
                      label:
                        slot.slot === "main"
                          ? isZh
                            ? "-- 选择默认模型 --"
                            : "-- Select default --"
                          : isZh
                            ? "跟随主会话模型 (自动)"
                            : "Follow session model (Auto)"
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
                    aria-label={translate(locale, "a11y.clearSlot")}
                    title={translate(locale, "a11y.clearSlot")}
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
          title={isZh ? "异常时自动切换备用模型" : "Auto switch fallback model"}
          description={
            isZh
              ? "主接口限流或超时时自动降级到指定备用模型"
              : "Fallback target when primary endpoint fails or throttles"
          }
          control={
            <ToggleSwitch
              checked={settings.code.autoSwitchModels}
              label="Auto switch fallback model"
              onChange={(autoSwitchModels) => void updateSettings({ code: { autoSwitchModels } })}
            />
          }
        />

        {settings.code.autoSwitchModels && (
          <SettingRow
            indented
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
            title={isZh ? "备用模型目标" : "Fallback model"}
            control={
              <EquaxisSelect
                ariaLabel="Fallback model"
                value={fallbackCombined}
                onChange={(val) => void handleFallbackModelChange(val)}
                searchable
                searchPlaceholder={isZh ? "搜索模型或服务商..." : "Search model or provider..."}
                emptyText={isZh ? "未找到匹配模型" : "No matching model"}
                className="w-[232px]"
                options={[
                  {
                    value: "",
                    label: isZh ? "自动从可用目录选取" : "Auto pick from catalog"
                  }
                ]}
                groups={availableOptionsByProvider.map(([providerId, opts]) => ({
                  label: providerId,
                  options: opts
                }))}
              />
            }
          />
        )}
      </SettingSection>

      {/* 2. 服务商、API Key 与自定义模型管理 */}
      <SettingSection
        title={isZh ? "服务商与凭据管理" : "Providers & API keys"}
        description={
          isZh
            ? "凭据安全写入 ~/.pi/agent/auth.json，自定义端点与模型同步写入 ~/.pi/agent/models.json"
            : "Keys persist to ~/.pi/agent/auth.json; endpoints & custom models persist to ~/.pi/agent/models.json"
        }
        action={
          <div className="relative">
            <button
              type="button"
              data-testid="models-add-provider-btn"
              onClick={() => setPresetMenuOpen((v) => !v)}
              className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]"
            >
              <Plus className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
              <span>{isZh ? "添加服务商" : "Add provider"}</span>
            </button>
            {presetMenuOpen && (
              <div
                className="eq-modal-enter absolute right-0 top-full z-30 mt-1.5 w-60 rounded-[10px] border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5"
                style={{ boxShadow: "var(--shadow-popover)" }}
              >
                <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  {isZh ? "选择服务商模板" : "Choose template"}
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
                      <span className="truncate">{preset.label}</span>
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
        <div className="grid grid-cols-1 divide-y divide-[var(--border-subtle)] md:grid-cols-[232px_1fr] md:divide-x md:divide-y-0">
          {/* 左侧服务商列表 */}
          <div className="max-h-[480px] space-y-0.5 overflow-y-auto p-2">
            {(snapshot?.providers ?? []).map((prov) => {
              const active = selectedId === prov.id && !draft?.isNewCustom;
              const isDefaultProvider = Boolean(mainSlot?.configured && mainSlot.provider === prov.id);
              return (
                <button
                  key={prov.id}
                  type="button"
                  data-testid={`provider-item-${prov.id}`}
                  onClick={() => handleSelectProvider(prov)}
                  className={`flex w-full items-center justify-between gap-2 rounded-md px-2 py-2 text-left transition-colors ${
                    active
                      ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                      : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <ProviderIcon
                      providerId={prov.id}
                      name={prov.name}
                      api={prov.api}
                      baseUrl={prov.baseUrl}
                      size="md"
                      showBadgeFrame
                      statusDot={prov.hasApiKey ? "ok" : prov.configured ? "configured" : "idle"}
                    />
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-[12px] font-medium">{prov.name}</span>
                        {isDefaultProvider && (
                          <span
                            data-testid={`provider-default-badge-${prov.id}`}
                            className="shrink-0 rounded bg-[var(--accent-soft)] px-1.5 py-[1px] text-[9.5px] font-semibold text-[var(--accent-primary)]"
                          >
                            {isZh ? "默认" : "Default"}
                          </span>
                        )}
                      </div>
                      <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">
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
            })}
          </div>

          {/* 右侧编辑表单 */}
          {draft ? (
            <div className="space-y-4 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-3">
                <div className="flex items-center gap-2.5">
                  <ProviderIcon
                    providerId={draft.id || "custom"}
                    name={draft.name}
                    api={draft.api}
                    baseUrl={draft.baseUrl}
                    size="lg"
                    showBadgeFrame
                  />
                  <span className="text-[14px] font-semibold text-[var(--text-primary)]">
                    {draft.isNewCustom
                      ? isZh
                        ? "新建自定义服务商"
                        : "New Custom Provider"
                      : draft.name || draft.id}
                  </span>
                  <span className="rounded-md bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--text-muted)]">
                    {draft.id || "new"}
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {!draft.isNewCustom && mainSlot?.configured && mainSlot.provider === draft.id ? (
                    <span
                      data-testid="provider-header-default-badge"
                      className="inline-flex items-center gap-1 rounded-md bg-[var(--accent-soft)] px-2 py-1 font-mono text-[10.5px] font-medium text-[var(--accent-primary)]"
                    >
                      <Star className="h-3 w-3 fill-current" />
                      <span>
                        {isZh ? "默认" : "Default"} · {mainSlot.model}
                      </span>
                    </span>
                  ) : (
                    !draft.isNewCustom &&
                    providerAvailableModels.length > 0 && (
                      <button
                        type="button"
                        data-testid="provider-set-default-btn"
                        disabled={savingSlotId === "main"}
                        onClick={() => void handleSetProviderAsDefault()}
                        className="inline-flex items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)] hover:text-[var(--accent-primary)] disabled:opacity-45"
                      >
                        <Star className="h-3 w-3" />
                        <span>{isZh ? "设为默认" : "Set default"}</span>
                      </button>
                    )
                  )}
                  {!draft.isNewCustom && selectedProvider?.configured && (
                    <button
                      type="button"
                      disabled={savingProvider}
                      onClick={() => void handleDeleteProvider()}
                      className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] text-[var(--text-muted)] hover:border-[var(--status-danger)] hover:text-[var(--status-danger)]"
                    >
                      <Trash2 className="h-3 w-3" />
                      <span>{isZh ? "移除配置/凭据" : "Remove config"}</span>
                    </button>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                    Provider ID
                  </label>
                  <input
                    value={draft.id}
                    disabled={!draft.isNewCustom}
                    onChange={(e) => setDraft({ ...draft, id: e.target.value })}
                    placeholder="e.g. openrouter-proxy"
                    className="h-8 w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)] disabled:opacity-60"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                    {isZh ? "显示名称" : "Display Name"}
                  </label>
                  <input
                    value={draft.name}
                    onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                    placeholder="Provider name"
                    className="h-8 w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                    {isZh ? "API 协议" : "API Protocol"}
                  </label>
                  <SelectControl
                    value={draft.api}
                    onChange={(apiVal) => setDraft({ ...draft, api: apiVal })}
                    className="w-full"
                    options={API_PROTOCOLS}
                  />
                </div>
                <div>
                  <div className="mb-1 flex items-center justify-between gap-2">
                    <label className="block text-[11px] font-medium text-[var(--text-secondary)]">
                      Base URL
                    </label>
                    {selectedProvider?.defaultBaseUrl && (
                      draft.baseUrl.trim() === selectedProvider.defaultBaseUrl ? (
                        <span className="rounded bg-[var(--bg-surface)] px-1.5 py-[1px] text-[10px] text-[var(--text-muted)]">
                          {isZh ? "默认" : "Default"}
                        </span>
                      ) : (
                        <button
                          type="button"
                          onClick={() =>
                            setDraft({ ...draft, baseUrl: selectedProvider.defaultBaseUrl ?? "" })
                          }
                          className="inline-flex items-center gap-1 text-[10.5px] text-[var(--accent-primary)] hover:underline"
                        >
                          <RotateCcw className="h-2.5 w-2.5" />
                          <span>{isZh ? "恢复默认" : "Reset default"}</span>
                        </button>
                      )
                    )}
                  </div>
                  <input
                    value={draft.baseUrl}
                    onChange={(e) => setDraft({ ...draft, baseUrl: e.target.value })}
                    placeholder={selectedProvider?.defaultBaseUrl ?? "https://api.example.com/v1"}
                    className="h-8 w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                  />
                </div>
              </div>

              {/* API Key 输入与脱敏状态 */}
              <div>
                <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                  <label className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-secondary)]">
                    <KeyRound className="h-3 w-3 text-[var(--accent-primary)]" />
                    <span>API Key</span>
                    {!draft.isNewCustom && selectedProvider?.hasApiKey && !draft.clearApiKey && (
                      <span className="rounded bg-[var(--status-ok-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--status-ok)]">
                        {selectedProvider.apiKeyMask} · {selectedProvider.apiKeySource}
                      </span>
                    )}
                    {selectedProvider?.envVarName && !selectedProvider?.hasApiKey && (
                      <span className="font-mono text-[10px] text-[var(--text-muted)]">
                        ENV: {selectedProvider.envVarName}
                      </span>
                    )}
                  </label>

                  {!draft.isNewCustom &&
                    (selectedProvider?.apiKeySource === "auth.json" ||
                      selectedProvider?.apiKeySource === "models.json") && (
                      <button
                        type="button"
                        onClick={() =>
                          setDraft({
                            ...draft,
                            apiKeyInput: "",
                            clearApiKey: !draft.clearApiKey
                          })
                        }
                        className={`text-[10.5px] ${
                          draft.clearApiKey
                            ? "font-medium text-[var(--status-danger)]"
                            : "text-[var(--text-muted)] hover:text-[var(--status-danger)]"
                        }`}
                      >
                        {draft.clearApiKey
                          ? isZh
                            ? "保存时将清除 Key (点此撤销)"
                            : "Will clear key on save (undo)"
                          : isZh
                            ? "清除已存 Key"
                            : "Clear stored key"}
                      </button>
                    )}
                </div>

                <div className="flex items-center gap-1.5">
                  <input
                    type={showKey ? "text" : "password"}
                    value={draft.apiKeyInput}
                    disabled={draft.clearApiKey}
                    onChange={(e) =>
                      setDraft({ ...draft, apiKeyInput: e.target.value, clearApiKey: false })
                    }
                    placeholder={
                      !draft.isNewCustom && selectedProvider?.hasApiKey
                        ? isZh
                          ? "已保存凭据 — 输入新 Key 将覆盖，留空保持不变"
                          : "Key stored — enter new value to rotate, or leave blank"
                        : isZh
                          ? "输入 API Key (加密写入 ~/.pi/agent/auth.json)"
                          : "Enter API Key"
                    }
                    className="h-8 flex-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)] disabled:opacity-50"
                  />
                  <button
                    type="button"
                    aria-label={showKey ? "Hide API key" : "Show API key"}
                    onClick={() => setShowKey((v) => !v)}
                    className="flex h-8 w-8 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  >
                    {showKey ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                  </button>
                </div>
              </div>

              {/* 自定义请求头 */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                    {isZh ? "自定义请求头 (Headers)" : "Custom Headers"}
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      setDraft({
                        ...draft,
                        headers: [...draft.headers, { key: "", value: "" }]
                      })
                    }
                    className="text-[11px] text-[var(--accent-primary)] hover:underline"
                  >
                    + {isZh ? "添加 Header" : "Add header"}
                  </button>
                </div>
                {draft.headers.map((h, idx) => (
                  <div key={idx} className="flex items-center gap-1.5">
                    <input
                      value={h.key}
                      onChange={(e) => {
                        const next = [...draft.headers];
                        next[idx] = { ...h, key: e.target.value };
                        setDraft({ ...draft, headers: next });
                      }}
                      placeholder="Header-Name"
                      className="h-7 w-40 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                    />
                    <input
                      value={h.value}
                      onChange={(e) => {
                        const next = [...draft.headers];
                        next[idx] = { ...h, value: e.target.value };
                        setDraft({ ...draft, headers: next });
                      }}
                      placeholder="value"
                      className="h-7 flex-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                    />
                    <button
                      type="button"
                      aria-label={translate(locale, "a11y.removeHeader")}
                      onClick={() =>
                        setDraft({
                          ...draft,
                          headers: draft.headers.filter((_, i) => i !== idx)
                        })
                      }
                      className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--status-danger)]"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>

              {/* 连通性探测结果 */}
              {testResult && (
                <div
                  className={`space-y-1.5 rounded-[10px] border px-3 py-2.5 text-[11.5px] ${
                    testResult.ok
                      ? "border-[var(--status-ok)]/40 bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                      : "border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] text-[var(--status-danger)]"
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium">{testResult.message}</span>
                    <span className="tabular-nums font-mono text-[10.5px]">
                      {testResult.statusCode ? `HTTP ${testResult.statusCode} · ` : ""}
                      {testResult.latencyMs}ms
                    </span>
                  </div>
                  <div className="truncate font-mono text-[10px] opacity-80">
                    {testResult.endpoint}
                  </div>
                  {testResult.ok && testResult.discoveredModels.length > 0 && (
                    <button
                      type="button"
                      onClick={handleImportDiscoveredModels}
                      className="mt-1 inline-flex items-center gap-1 rounded-md border border-[var(--status-ok)]/45 bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]"
                    >
                      <Plus className="h-3 w-3 text-[var(--status-ok)]" />
                      <span>
                        {isZh
                          ? `导入探测到的 ${testResult.discoveredModels.length} 个模型`
                          : `Import ${testResult.discoveredModels.length} discovered models`}
                      </span>
                    </button>
                  )}
                </div>
              )}

              {/* 可用与内置模型目录（支持一键设为默认） */}
              {!draft.isNewCustom && providerAvailableModels.length > 0 && (
                <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[12px] font-medium text-[var(--text-primary)]">
                      {isZh
                        ? `可用模型目录 (${providerAvailableModels.length})`
                        : `Available models (${providerAvailableModels.length})`}
                    </span>
                    {providerAvailableModels.length > 6 && (
                      <div className="relative">
                        <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-[var(--text-muted)]" />
                        <input
                          value={catalogQuery}
                          onChange={(e) => setCatalogQuery(e.target.value)}
                          placeholder={isZh ? "筛选模型..." : "Filter models..."}
                          className="h-6.5 w-44 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-input)] pl-6 pr-2 text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                        />
                      </div>
                    )}
                  </div>

                  {filteredAvailableModels.length === 0 ? (
                    <div className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-[11.5px] text-[var(--text-muted)]">
                      {isZh ? "未找到匹配的模型" : "No matching models"}
                    </div>
                  ) : (
                    <div className="max-h-44 space-y-1 overflow-y-auto pr-0.5">
                      {filteredAvailableModels.map((m) => {
                        const isMainDefault = Boolean(
                          mainSlot?.configured &&
                            mainSlot.provider === draft.id &&
                            mainSlot.model === m.id
                        );
                        const isCustom = customModelIdSet.has(m.id);
                        return (
                          <div
                            key={`${m.provider}/${m.id}`}
                            data-testid={`catalog-model-row-${m.id}`}
                            className={`flex items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-[11.5px] ${
                              isMainDefault
                                ? "border-[var(--accent-primary)]/45 bg-[var(--accent-soft)]/50"
                                : "border-[var(--border-subtle)] bg-[var(--bg-surface)]"
                            }`}
                          >
                            <div className="flex min-w-0 items-center gap-2">
                              <span className="truncate font-medium text-[var(--text-primary)]">
                                {m.name && m.name !== m.id ? m.name : m.id}
                              </span>
                              {m.name && m.name !== m.id && (
                                <span className="truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                                  {m.id}
                                </span>
                              )}
                              <span className="shrink-0 rounded bg-[var(--bg-elevated)] px-1.5 py-[1px] text-[9.5px] text-[var(--text-muted)]">
                                {isCustom ? (isZh ? "自定义" : "Custom") : isZh ? "内置" : "Built-in"}
                              </span>
                            </div>

                            {isMainDefault ? (
                              <span className="inline-flex shrink-0 items-center gap-1 rounded bg-[var(--accent-soft)] px-2 py-0.5 text-[10.5px] font-semibold text-[var(--accent-primary)]">
                                <Check className="h-3 w-3" />
                                <span>{isZh ? "默认" : "Default"}</span>
                              </span>
                            ) : (
                              <button
                                type="button"
                                disabled={savingSlotId === "main"}
                                onClick={() => void handleSlotChange("main", `${draft.id}/${m.id}`)}
                                className="inline-flex shrink-0 items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)] hover:border-[var(--accent-primary)] hover:text-[var(--accent-primary)] disabled:opacity-45"
                              >
                                <Star className="h-2.5 w-2.5" />
                                <span>{isZh ? "设为默认" : "Set default"}</span>
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* 自定义 / 覆写模型清单 */}
              <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[12px] font-medium text-[var(--text-primary)]">
                    {isZh ? "自定义 / 扩展模型列表" : "Custom / Override models"}
                  </span>
                  {!draft.isNewCustom && (selectedProvider?.builtinModelCount ?? 0) > 0 && (
                    <span className="text-[10.5px] text-[var(--text-muted)]">
                      {isZh
                        ? `已内置 ${selectedProvider?.builtinModelCount} 个标准模型`
                        : `${selectedProvider?.builtinModelCount} built-in models`}
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-1.5">
                  <input
                    value={newModelId}
                    onChange={(e) => setNewModelId(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        handleAddModel();
                      }
                    }}
                    placeholder={isZh ? "输入模型 ID，如 deepseek-chat / qwen3-32b" : "Model ID..."}
                    className="h-8 flex-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 font-mono text-[11.5px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                  />
                  <button
                    type="button"
                    onClick={handleAddModel}
                    disabled={!newModelId.trim()}
                    className="inline-flex h-8 items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 text-[11.5px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)] disabled:opacity-45"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    <span>{isZh ? "添加" : "Add"}</span>
                  </button>
                </div>

                {draft.models.length > 0 && (
                  <div className="max-h-48 space-y-1.5 overflow-y-auto pr-0.5">
                    {draft.models.map((m, idx) => (
                      <div
                        key={m.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11.5px]"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-mono font-medium text-[var(--text-primary)]">
                            {m.id}
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-2 text-[10.5px] text-[var(--text-muted)]">
                            <label className="inline-flex items-center gap-1">
                              <span>Ctx</span>
                              <input
                                type="number"
                                min={1}
                                value={m.contextWindow ?? ""}
                                onChange={(e) => {
                                  const raw = e.target.value.trim();
                                  const val = raw ? Number(raw) : undefined;
                                  const next = [...draft.models];
                                  next[idx] = {
                                    ...m,
                                    contextWindow: val && val > 0 ? Math.round(val) : undefined
                                  };
                                  setDraft({ ...draft, models: next });
                                }}
                                placeholder="128000"
                                className="tabular-nums h-5 w-18 rounded border border-[var(--border-subtle)] bg-[var(--bg-input)] px-1 font-mono text-[10px] text-[var(--text-primary)] outline-none"
                              />
                            </label>
                            <label className="inline-flex items-center gap-1">
                              <span>Max</span>
                              <input
                                type="number"
                                min={1}
                                value={m.maxTokens ?? ""}
                                onChange={(e) => {
                                  const raw = e.target.value.trim();
                                  const val = raw ? Number(raw) : undefined;
                                  const next = [...draft.models];
                                  next[idx] = {
                                    ...m,
                                    maxTokens: val && val > 0 ? Math.round(val) : undefined
                                  };
                                  setDraft({ ...draft, models: next });
                                }}
                                placeholder="16384"
                                className="tabular-nums h-5 w-16 rounded border border-[var(--border-subtle)] bg-[var(--bg-input)] px-1 font-mono text-[10px] text-[var(--text-primary)] outline-none"
                              />
                            </label>
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            onClick={() => {
                              const next = [...draft.models];
                              next[idx] = { ...m, reasoning: !m.reasoning };
                              setDraft({ ...draft, models: next });
                            }}
                            className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                              m.reasoning
                                ? "bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                                : "bg-[var(--bg-chrome)] text-[var(--text-muted)]"
                            }`}
                          >
                            Reasoning
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              const hasImg = m.input.includes("image");
                              const next = [...draft.models];
                              next[idx] = {
                                ...m,
                                input: hasImg ? ["text"] : ["text", "image"]
                              };
                              setDraft({ ...draft, models: next });
                            }}
                            className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                              m.input.includes("image")
                                ? "bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                                : "bg-[var(--bg-chrome)] text-[var(--text-muted)]"
                            }`}
                          >
                            Image
                          </button>
                          <button
                            type="button"
                            aria-label={translate(locale, "a11y.removeModel", { id: m.id })}
                            onClick={() =>
                              setDraft({
                                ...draft,
                                models: draft.models.filter((item) => item.id !== m.id)
                              })
                            }
                            className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--status-danger-soft)] hover:text-[var(--status-danger)]"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* 底部保存与探测按钮 */}
              <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--border-subtle)] pt-3">
                <button
                  type="button"
                  data-testid="models-test-connection-btn"
                  disabled={testingConn || !draft.baseUrl.trim()}
                  onClick={() => void handleTestConnection()}
                  className="inline-flex h-8 items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-[12px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)] disabled:opacity-45"
                >
                  {testingConn ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Wifi className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                  )}
                  <span>{isZh ? "测试连通性" : "Test connection"}</span>
                </button>
                <button
                  type="button"
                  data-testid="models-save-provider-btn"
                  disabled={savingProvider || !draft.id.trim()}
                  onClick={() => void handleSaveProvider()}
                  className="inline-flex h-8 items-center gap-1.5 rounded-md bg-[var(--accent-primary)] px-3.5 text-[12px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-45"
                >
                  {savingProvider ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Check className="h-3.5 w-3.5" />
                  )}
                  <span>{isZh ? "保存配置" : "Save provider"}</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="flex items-center justify-center p-8 text-[12px] text-[var(--text-muted)]">
              {isZh ? "请选择左侧服务商或点击「添加服务商」" : "Select or add a provider"}
            </div>
          )}
        </div>
      </SettingSection>

      {snapshot && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-1 font-mono text-[10.5px] text-[var(--text-muted)]">
          <span>models: {snapshot.modelsJsonPath}</span>
          <span>auth: {snapshot.authJsonPath}</span>
        </div>
      )}
        </>
      )}
    </div>
  );
};
