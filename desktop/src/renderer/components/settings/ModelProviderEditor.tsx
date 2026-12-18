import React, { useEffect, useId, useRef, useState } from "react";
import { EqIcon } from "../EquaxisIcons";
import {
  Check,
  KeyRound,
  Loader2,
  Plus,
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
import { useT, type Locale } from "../../lib/i18n";
import { isImeComposingKeyEvent } from "../../lib/useImeSafeEnter";
import { ProviderIcon } from "../ProviderIcon";
import { SelectControl } from "./SettingsPrimitives";
import { API_PROTOCOLS } from "./model-presets";

/**
 * 厂商表单草稿状态（用于编辑并提交 `modelsProviderUpsert`）。
 */
export interface ProviderDraft {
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

/**
 * 将后端返回的服务商摘要转换初始化为可编辑表单草稿。
 */
export function providerToDraft(provider: ModelProviderSummary): ProviderDraft {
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

export interface ModelProviderEditorProps {
  draft: ProviderDraft | null;
  locale: Locale;
  selectedProvider: ModelProviderSummary | null;
  mainScope?: "project" | "user";
  mainSlot: ModelsConfigSnapshot["slots"][number] | null;
  providerAvailableModels: ModelsConfigSnapshot["availableModels"];
  filteredAvailableModels: ModelsConfigSnapshot["availableModels"];
  customModelIdSet: ReadonlySet<string>;
  catalogQuery: string;
  onCatalogQueryChange: (q: string) => void;
  newModelId: string;
  onNewModelIdChange: (id: string) => void;
  showKey: boolean;
  onToggleShowKey: () => void;
  savingProvider: boolean;
  savingSlotId: ModelSlotId | null;
  testingConn: boolean;
  testResult: ModelConnectionTestResult | null;
  onDraftChange: (next: ProviderDraft) => void;
  onSetProviderAsDefault: () => void;
  onDeleteProvider: () => void;
  onSlotChange: (slotId: ModelSlotId, combinedValue: string) => void;
  onTestConnection: () => void;
  onSaveProvider: () => void;
  onImportDiscoveredModels: () => void;
  onAddModel: () => void;
}

/**
 * 模型服务商右侧编辑面板：采用容器查询、内部独立滚动与吸底操作栏，防止窄窗下被裁切或按钮失联。
 */
export const ModelProviderEditor: React.FC<ModelProviderEditorProps> = ({
  draft,
  locale,
  selectedProvider,
  mainSlot,
  mainScope,
  providerAvailableModels,
  filteredAvailableModels,
  customModelIdSet,
  catalogQuery,
  onCatalogQueryChange,
  newModelId,
  onNewModelIdChange,
  showKey,
  onToggleShowKey,
  savingProvider,
  savingSlotId,
  testingConn,
  testResult,
  onDraftChange,
  onSetProviderAsDefault,
  onDeleteProvider,
  onSlotChange,
  onTestConnection,
  onSaveProvider,
  onImportDiscoveredModels,
  onAddModel
}) => {
  const t = useT(locale);
  const editorScrollRef = useRef<HTMLDivElement>(null);
  const fieldIdPrefix = useId();
  const [catalogLimit, setCatalogLimit] = useState(12);
  const [editLimit, setEditLimit] = useState(8);
  useEffect(() => setCatalogLimit(12), [draft?.id, catalogQuery]);
  useEffect(() => setEditLimit(8), [draft?.id]);
  const providerIdInputId = `${fieldIdPrefix}-provider-id`;
  const displayNameInputId = `${fieldIdPrefix}-display-name`;
  const baseUrlInputId = `${fieldIdPrefix}-base-url`;
  const apiKeyInputId = `${fieldIdPrefix}-api-key`;

  // 切换选中厂商或新建自定义草稿时自动滚回编辑区顶部
  useEffect(() => {
    if (editorScrollRef.current) {
      editorScrollRef.current.scrollTop = 0;
    }
  }, [draft?.id, draft?.isNewCustom]);

  if (!draft) {
    return (
      <div className="flex min-w-0 items-center justify-center p-8 text-[12px] text-[var(--text-muted)] md:h-[560px]">
        {t("sx.models.selectOrAddProvider")}
      </div>
    );
  }

  const previousUrl = selectedProvider?.baseUrl || selectedProvider?.defaultBaseUrl;
  const changedOrigin = (() => {
    if (!previousUrl || draft.isNewCustom || !draft.baseUrl.trim()) return false;
    try { return new URL(previousUrl).origin !== new URL(draft.baseUrl.trim()).origin; }
    catch { return false; }
  })();

  const setDefaultLabel = mainScope === "project" ? t("sx.models.setProject") :
    mainScope === "user" ? t("sx.models.setUser") : t("sx.models.setDefault");
  const defaultLabel = mainScope === "project" ? t("sx.models.project") :
    mainScope === "user" ? t("sx.models.user") : t("sx.models.defaultBadge");
  const headerDisplayName = draft.isNewCustom
    ? t("sx.models.newCustomProvider")
    : draft.name || draft.id;

  return (
    <div className="flex min-w-0 flex-col @container md:h-[560px]">
      {/* 顶部固定厂商头 */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-3">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <ProviderIcon
            providerId={draft.id || "custom"}
            name={draft.name}
            api={draft.api}
            baseUrl={draft.baseUrl}
            size="lg"
            showBadgeFrame
          />
          <span
            title={headerDisplayName}
            className="truncate text-[14px] font-semibold text-[var(--text-primary)]"
          >
            {headerDisplayName}
          </span>
          <span
            title={draft.id || "new"}
            className="max-w-[140px] shrink-0 truncate rounded-md bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--text-muted)]"
          >
            {draft.id || "new"}
          </span>
        </div>

        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
          {!draft.isNewCustom && mainSlot?.configured && mainSlot.provider === draft.id ? (
            <span
              data-testid="provider-header-default-badge"
              className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-md bg-[var(--accent-soft)] px-2 py-1 font-mono text-[10.5px] font-medium text-[var(--accent-primary)]"
            >
              <Star className="h-3 w-3 shrink-0 fill-current" />
              <span
                title={`${defaultLabel} · ${mainSlot.model}`}
                className="truncate"
              >
                {defaultLabel} · {mainSlot.model}
              </span>
            </span>
          ) : (
            !draft.isNewCustom &&
            providerAvailableModels.length > 0 && (
              <button
                type="button"
                data-testid="provider-set-default-btn"
                disabled={savingSlotId === "main"}
                onClick={onSetProviderAsDefault}
                className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)] hover:text-[var(--accent-primary)] disabled:opacity-45"
              >
                <Star className="h-3 w-3" />
                <span>{setDefaultLabel}</span>
              </button>
            )
          )}
          {!draft.isNewCustom && selectedProvider?.configured && (
            <button
              type="button"
              disabled={savingProvider}
              onClick={onDeleteProvider}
              className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] text-[var(--text-muted)] hover:border-[var(--status-danger)] hover:text-[var(--status-danger)]"
            >
              <Trash2 className="h-3 w-3" />
              <span>{t("sx.models.removeConfig")}</span>
            </button>
          )}
        </div>
      </div>

      {/* 中部可滚动表单区 */}
      <div
        ref={editorScrollRef}
        className="min-h-0 min-w-0 flex-1 space-y-4 overflow-y-auto px-4 py-3.5"
      >
        <div className="grid grid-cols-1 gap-3 @[480px]:grid-cols-2">
          <div className="min-w-0">
            <label
              htmlFor={providerIdInputId}
              className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]"
            >
              Provider ID
            </label>
            <input
              id={providerIdInputId}
              value={draft.id}
              disabled={!draft.isNewCustom}
              onChange={(e) => onDraftChange({ ...draft, id: e.target.value })}
              placeholder="e.g. openrouter-proxy"
              className="h-8 w-full min-w-0 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)] disabled:opacity-60"
            />
          </div>
          <div className="min-w-0">
            <label
              htmlFor={displayNameInputId}
              className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]"
            >
              {t("sx.models.displayName")}
            </label>
            <input
              id={displayNameInputId}
              value={draft.name}
              onChange={(e) => onDraftChange({ ...draft, name: e.target.value })}
              placeholder="Provider name"
              className="h-8 w-full min-w-0 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 @[520px]:grid-cols-2">
          <div className="min-w-0">
            <div className="mb-1 text-[11px] font-medium text-[var(--text-secondary)]">
              {t("sx.models.apiProtocol")}
            </div>
            <SelectControl
              ariaLabel={t("sx.models.apiProtocol")}
              value={draft.api}
              onChange={(apiVal) => onDraftChange({ ...draft, api: apiVal })}
              className="w-full min-w-0"
              options={API_PROTOCOLS}
            />
          </div>
          <div className="min-w-0">
            <div className="mb-1 flex min-w-0 flex-wrap items-center justify-between gap-2">
              <label
                htmlFor={baseUrlInputId}
                className="block text-[11px] font-medium text-[var(--text-secondary)]"
              >
                Base URL
              </label>
              {selectedProvider?.defaultBaseUrl &&
                (draft.baseUrl.trim() === selectedProvider.defaultBaseUrl ? (
                  <span className="rounded bg-[var(--bg-surface)] px-1.5 py-[1px] text-[10px] text-[var(--text-muted)]">
                    {t("sx.models.defaultBadge")}
                  </span>
                ) : (
                  <button
                    type="button"
                    onClick={() =>
                      onDraftChange({
                        ...draft,
                        baseUrl: selectedProvider.defaultBaseUrl ?? ""
                      })
                    }
                    className="inline-flex items-center gap-1 text-[10.5px] text-[var(--accent-primary)] hover:underline"
                  >
                    <RotateCcw className="h-2.5 w-2.5" />
                    <span>{t("sx.models.resetDefault")}</span>
                  </button>
                ))}
            </div>
            <input
              id={baseUrlInputId}
              value={draft.baseUrl}
              onChange={(e) => onDraftChange({ ...draft, baseUrl: e.target.value })}
              placeholder={selectedProvider?.defaultBaseUrl ?? "https://api.example.com/v1"}
              className="h-8 w-full min-w-0 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
            />
          </div>
        </div>

        {changedOrigin && (selectedProvider?.hasApiKey || draft.headers.length > 0) && (
          <div role="status" data-testid="provider-change-origin" className="rounded-lg bg-[var(--status-warn-soft)] p-3 text-xs leading-5 text-[var(--text-primary)]">
            {t("sx.models.credentialReset")}
            {draft.headers.length > 0 && (
              <button type="button" className="ml-2 text-[var(--accent-primary)] underline"
                onClick={() => onDraftChange({ ...draft, headers: [] })}>{t("sx.models.clearHeaders")}</button>
            )}
          </div>
        )}

        {/* API Key 输入与脱敏状态 */}
        <div className="min-w-0">
          <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
            <label
              htmlFor={apiKeyInputId}
              className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-1.5 text-[11px] font-medium text-[var(--text-secondary)]"
            >
              <KeyRound className="h-3 w-3 shrink-0 text-[var(--accent-primary)]" />
              <span>API Key</span>
              {!draft.isNewCustom && selectedProvider?.hasApiKey && !draft.clearApiKey && (
                <span className="max-w-full truncate rounded bg-[var(--status-ok-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--status-ok)]">
                  {selectedProvider.apiKeyMask} · {selectedProvider.apiKeySource}
                </span>
              )}
              {selectedProvider?.envVarName && !selectedProvider?.hasApiKey && (
                <span className="truncate font-mono text-[10px] text-[var(--text-muted)]">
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
                    onDraftChange({
                      ...draft,
                      apiKeyInput: "",
                      clearApiKey: !draft.clearApiKey
                    })
                  }
                  className={`shrink-0 text-[10.5px] ${
                    draft.clearApiKey
                      ? "font-medium text-[var(--status-danger)]"
                      : "text-[var(--text-muted)] hover:text-[var(--status-danger)]"
                  }`}
                >
                  {draft.clearApiKey
                    ? t("sx.models.undoClearKey")
                    : t("sx.models.clearStoredKey")}
                </button>
              )}
          </div>

          <div className="flex min-w-0 items-center gap-1.5">
            <input
              id={apiKeyInputId}
              type={showKey ? "text" : "password"}
              value={draft.apiKeyInput}
              disabled={draft.clearApiKey}
              onChange={(e) =>
                onDraftChange({ ...draft, apiKeyInput: e.target.value, clearApiKey: false })
              }
              placeholder={
                !draft.isNewCustom && selectedProvider?.hasApiKey
                  ? t("sx.models.keyStoredPlaceholder")
                  : t("sx.models.enterKeyPlaceholder")
              }
              className="h-8 min-w-0 flex-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)] disabled:opacity-50"
            />
            <button
              type="button"
              aria-label={showKey ? t("sx.models.hideApiKey") : t("sx.models.showApiKey")}
              onClick={onToggleShowKey}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              {showKey ? <EqIcon name="eye-off" size={14} className="h-3.5 w-3.5" /> : <EqIcon name="eye" size={14} className="h-3.5 w-3.5" />}
            </button>
          </div>
        </div>

        {/* 自定义请求头 */}
        <div className="min-w-0 space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-medium text-[var(--text-secondary)]">
              {t("sx.models.customHeaders")}
            </span>
            <button
              type="button"
              onClick={() =>
                onDraftChange({
                  ...draft,
                  headers: [...draft.headers, { key: "", value: "" }]
                })
              }
              className="shrink-0 text-[11px] text-[var(--accent-primary)] hover:underline"
            >
              + {t("sx.models.addHeader")}
            </button>
          </div>
          {draft.headers.map((h, idx) => (
            <div
              key={idx}
              className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto] items-center gap-1.5"
            >
              <input
                aria-label={t("sx.models.headerName")}
                value={h.key}
                onChange={(e) => {
                  const next = [...draft.headers];
                  next[idx] = { ...h, key: e.target.value };
                  onDraftChange({ ...draft, headers: next });
                }}
                placeholder="Header-Name"
                className="h-7 w-full min-w-0 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
              />
              <input
                type="password"
                autoComplete="off"
                aria-label={t("sx.models.headerValue")}
                value={h.value}
                onChange={(e) => {
                  const next = [...draft.headers];
                  next[idx] = { ...h, value: e.target.value };
                  onDraftChange({ ...draft, headers: next });
                }}
                placeholder="value"
                className="h-7 w-full min-w-0 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
              />
              <button
                type="button"
                aria-label={t("a11y.removeHeader")}
                onClick={() =>
                  onDraftChange({
                    ...draft,
                    headers: draft.headers.filter((_, i) => i !== idx)
                  })
                }
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--status-danger)]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
        </div>

        {/* 连通性探测结果 */}
        {testResult && (
          <div
            className={`min-w-0 space-y-1.5 rounded-[10px] border px-3 py-2.5 text-[11.5px] ${
              testResult.ok
                ? "border-[var(--status-ok)]/40 bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                : "border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] text-[var(--status-danger)]"
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="min-w-0 flex-1 font-medium break-words">
                {testResult.message}
              </span>
              <span className="tabular-nums shrink-0 font-mono text-[10.5px]">
                {testResult.statusCode ? `HTTP ${testResult.statusCode} · ` : ""}
                {testResult.latencyMs}ms
              </span>
            </div>
            <div className="break-all font-mono text-[10px] opacity-80">
              {testResult.endpoint}
            </div>
            {testResult.ok && testResult.discoveredModels.length > 0 && (
              <button
                type="button"
                onClick={onImportDiscoveredModels}
                className="mt-1 inline-flex items-center gap-1 rounded-md border border-[var(--status-ok)]/45 bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]"
              >
                <Plus className="h-3 w-3 text-[var(--status-ok)]" />
                <span>
                  {t("sx.models.importDiscoveredBtn", {
                    count: testResult.discoveredModels.length
                  })}
                </span>
              </button>
            )}
          </div>
        )}

        {/* 可用与内置模型目录（支持一键设为默认） */}
        {!draft.isNewCustom && providerAvailableModels.length > 0 && (
          <div className="min-w-0 space-y-2 border-t border-[var(--border-subtle)] pt-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[12px] font-medium text-[var(--text-primary)]">
                {t("sx.models.availableCount", { count: providerAvailableModels.length })}
              </span>
              {providerAvailableModels.length > 6 && (
                <div className="relative w-full max-w-[190px] min-w-0">
                  <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-[var(--text-muted)]" />
                  <input
                    value={catalogQuery}
                    onChange={(e) => onCatalogQueryChange(e.target.value)}
                    placeholder={t("sx.models.filterModelsPlaceholder")}
                    className="h-6.5 w-full min-w-0 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-input)] pr-2 pl-6 text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                  />
                </div>
              )}
            </div>

            {filteredAvailableModels.length === 0 ? (
              <div className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-[11.5px] text-[var(--text-muted)]">
                {t("sx.models.noMatchingModels")}
              </div>
            ) : (
              <div className="max-h-56 space-y-1 overflow-y-auto pr-0.5">
                {filteredAvailableModels.slice(0, catalogLimit).map((m) => {
                  const isMainDefault = Boolean(
                    mainSlot?.configured &&
                      mainSlot.provider === draft.id &&
                      mainSlot.model === m.id
                  );
                  const isCustom = customModelIdSet.has(m.id);
                  const displayTitle = m.name && m.name !== m.id ? m.name : m.id;
                  return (
                    <div
                      key={`${m.provider}/${m.id}`}
                      data-testid={`catalog-model-row-${m.id}`}
                      className={`flex min-w-0 items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-[11.5px] ${
                        isMainDefault
                          ? "border-[var(--accent-primary)]/45 bg-[var(--accent-soft)]/50"
                          : "border-[var(--border-subtle)] bg-[var(--bg-surface)]"
                      }`}
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-2">
                        <ProviderIcon
                          providerId={draft.id || m.provider}
                          name={draft.name}
                          api={m.api ?? draft.api}
                          baseUrl={m.baseUrl ?? draft.baseUrl}
                          modelId={m.id}
                          modelName={m.name}
                          size="sm"
                          showBadgeFrame
                        />
                        <span
                          title={displayTitle}
                          className="truncate font-medium text-[var(--text-primary)]"
                        >
                          {displayTitle}
                        </span>
                        {m.name && m.name !== m.id && (
                          <span
                            title={m.id}
                            className="truncate font-mono text-[10.5px] text-[var(--text-muted)]"
                          >
                            {m.id}
                          </span>
                        )}
                        <span className="shrink-0 rounded bg-[var(--bg-elevated)] px-1.5 py-[1px] text-[9.5px] text-[var(--text-muted)]">
                          {isCustom ? t("sx.models.tagCustom") : t("sx.models.tagBuiltin")}
                        </span>
                      </div>

                      {isMainDefault ? (
                        <span className="inline-flex shrink-0 items-center gap-1 rounded bg-[var(--accent-soft)] px-2 py-0.5 text-[10.5px] font-semibold text-[var(--accent-primary)]">
                          <Check className="h-3 w-3" />
                          <span>{t("sx.models.defaultBadge")}</span>
                        </span>
                      ) : (
                        <button
                          type="button"
                          disabled={savingSlotId === "main"}
                          onClick={() => onSlotChange("main", `${draft.id}/${m.id}`)}
                          className="inline-flex shrink-0 items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)] hover:border-[var(--accent-primary)] hover:text-[var(--accent-primary)] disabled:opacity-45"
                        >
                          <Star className="h-2.5 w-2.5" />
                          <span>{setDefaultLabel}</span>
                        </button>
                      )}
                    </div>
                  );
                })}
                {filteredAvailableModels.length > catalogLimit && (
                  <button className="w-full rounded py-2 text-xs text-[var(--accent-primary)] hover:bg-[var(--bg-hover)]"
                    type="button" data-testid="catalog-show-more" onClick={() => setCatalogLimit(n => n + 25)}>
                    {t("sx.live.showMore", {count: Math.min(25, filteredAvailableModels.length - catalogLimit)})}
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {/* 自定义 / 覆写模型清单 */}
        <div className="min-w-0 space-y-2 border-t border-[var(--border-subtle)] pt-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[12px] font-medium text-[var(--text-primary)]">
              {t("sx.models.customModelsTitle")}
            </span>
            {!draft.isNewCustom && (selectedProvider?.builtinModelCount ?? 0) > 0 && (
              <span className="text-[10.5px] text-[var(--text-muted)]">
                {t("sx.models.builtinCountNote", {
                  count: selectedProvider?.builtinModelCount ?? 0
                })}
              </span>
            )}
          </div>

          <div className="flex min-w-0 items-center gap-1.5">
            <input
              value={newModelId}
              onChange={(e) => onNewModelIdChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !isImeComposingKeyEvent(e)) {
                  e.preventDefault();
                  onAddModel();
                }
              }}
              placeholder={t("sx.models.modelIdPlaceholder")}
              className="h-8 min-w-0 flex-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 font-mono text-[11.5px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
            />
            <button
              type="button"
              onClick={onAddModel}
              disabled={!newModelId.trim()}
              className="inline-flex h-8 shrink-0 items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 text-[11.5px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)] disabled:opacity-45"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{t("sx.models.addModelBtn")}</span>
            </button>
          </div>

          {draft.models.length > 0 && (
            <div className="max-h-60 space-y-1.5 overflow-y-auto pr-0.5">
              {draft.models.slice(0, editLimit).map((m, idx) => (
                <div
                  key={m.id}
                  className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11.5px]"
                >
                  <div className="flex min-w-0 flex-1 items-start gap-2">
                    <ProviderIcon
                      providerId={draft.id || "custom"}
                      name={draft.name}
                      api={draft.api}
                      baseUrl={draft.baseUrl}
                      modelId={m.id}
                      modelName={m.name}
                      size="sm"
                      showBadgeFrame
                      className="mt-0.5"
                    />
                    <div className="min-w-0 flex-1">
                      <div
                        title={m.id}
                        className="truncate font-mono font-medium text-[var(--text-primary)]"
                      >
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
                              onDraftChange({ ...draft, models: next });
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
                              onDraftChange({ ...draft, models: next });
                            }}
                            placeholder="16384"
                            className="tabular-nums h-5 w-16 rounded border border-[var(--border-subtle)] bg-[var(--bg-input)] px-1 font-mono text-[10px] text-[var(--text-primary)] outline-none"
                          />
                        </label>
                      </div>
                    </div>
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center gap-1">
                    <button
                      type="button"
                      onClick={() => {
                        const next = [...draft.models];
                        next[idx] = { ...m, reasoning: !m.reasoning };
                        onDraftChange({ ...draft, models: next });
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
                        onDraftChange({ ...draft, models: next });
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
                      aria-label={t("a11y.removeModel", { id: m.id })}
                      onClick={() =>
                        onDraftChange({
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
                {draft.models.length > editLimit && (
                  <button className="w-full rounded py-2 text-xs text-[var(--accent-primary)] hover:bg-[var(--bg-hover)]"
                    type="button" onClick={() => setEditLimit(n => n + 25)}>
                    {t("sx.live.showMore", {count: Math.min(25, draft.models.length - editLimit)})}
                  </button>
                )}
            </div>
          )}
        </div>
      </div>

      {/* 底部吸底操作栏 */}
      <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 px-4 py-2.5">
        <button
          type="button"
          data-testid="models-test-connection-btn"
          disabled={testingConn || !draft.baseUrl.trim()}
          onClick={onTestConnection}
          className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-[12px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)] disabled:opacity-45"
        >
          {testingConn ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Wifi className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
          )}
          <span>{t("sx.models.testConnBtn")}</span>
        </button>
        <button
          type="button"
          data-testid="models-save-provider-btn"
          disabled={savingProvider || !draft.id.trim()}
          onClick={onSaveProvider}
          className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md bg-[var(--accent-primary)] px-3.5 text-[12px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-45"
        >
          {savingProvider ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Check className="h-3.5 w-3.5" />
          )}
          <span>{t("sx.models.saveProviderBtn")}</span>
        </button>
      </div>
    </div>
  );
};
