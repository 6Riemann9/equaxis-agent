import React, { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Loader2, Mic } from "lucide-react";
import type { DesktopVoiceSettings, VoiceSttProvider } from "@shared/protocol";
import {
  CLOUD_STT_PROVIDER_PRESETS,
  detectCloudSttPresetId,
  getCloudSttPresetOptions,
  getLocalWhisperBinaryOptions,
  getVoiceApiKeyEnvOptions,
  getVoiceLanguageOptions,
  getVoiceModelOptions,
  isWebSpeechSupported,
  normalizeVoiceSettings,
  resolveBrowserSpeechLang,
  resolveModelOnProviderSwitch,
  resolveSelectOrCustomValue,
  VOICE_CUSTOM_OPTION
} from "../../lib/voice-dictation";
import { useT } from "../../lib/i18n";
import { useDesktopStore } from "../../store/useDesktopStore";
import {
  SegmentedControl,
  SelectControl,
  SettingRow,
  SettingSection,
  ToggleSwitch
} from "./SettingsPrimitives";

interface VoiceCustomModeState {
  language: boolean;
  model: boolean;
  localBinary: boolean;
  endpoint: boolean;
  apiKeyEnvVar: boolean;
}

function buildInitialCustomMode(norm: DesktopVoiceSettings): VoiceCustomModeState {
  const cloudPresetId = detectCloudSttPresetId(norm.endpoint);
  const langPresetValues = getVoiceLanguageOptions(norm.provider, true)
    .map((o) => o.value)
    .filter((v) => v !== VOICE_CUSTOM_OPTION);
  const modelPresetValues = getVoiceModelOptions(norm.provider, cloudPresetId, true)
    .map((o) => o.value)
    .filter((v) => v !== VOICE_CUSTOM_OPTION);
  const binaryPresetValues = getLocalWhisperBinaryOptions(true)
    .map((o) => o.value)
    .filter((v) => v !== VOICE_CUSTOM_OPTION);
  const envPresetValues = getVoiceApiKeyEnvOptions(true)
    .map((o) => o.value)
    .filter((v) => v !== VOICE_CUSTOM_OPTION);

  return {
    language: resolveSelectOrCustomValue(norm.language, langPresetValues).isCustom,
    model:
      norm.provider === "browser-speech"
        ? false
        : resolveSelectOrCustomValue(norm.model, modelPresetValues).isCustom,
    localBinary: resolveSelectOrCustomValue(norm.localBinary, binaryPresetValues).isCustom,
    endpoint: cloudPresetId === VOICE_CUSTOM_OPTION,
    apiKeyEnvVar: resolveSelectOrCustomValue(norm.apiKeyEnvVar, envPresetValues).isCustom
  };
}

/**
 * 「语音」设置页的听写与 STT 引擎组件：
 * 按所选 STT 引擎动态提供语言、模型、服务商预设及本地 CLI 下拉选择，并按需展开自定义兜底输入框。
 */
export const VoiceSettingsSection: React.FC = () => {
  const settings = useDesktopStore((s) => s.settings);
  const updateSettings = useDesktopStore((s) => s.updateSettings);
  const t = useT(settings.appearance.locale);
  const isZhLocale = t.locale === "zh";

  const initialVoice = normalizeVoiceSettings(settings.voice);
  const [voiceEnabledDraft, setVoiceEnabledDraft] = useState(initialVoice.enabled);
  const [voiceProviderDraft, setVoiceProviderDraft] = useState<VoiceSttProvider>(
    initialVoice.provider
  );
  const [voiceEndpointDraft, setVoiceEndpointDraft] = useState(initialVoice.endpoint);
  const [voiceModelDraft, setVoiceModelDraft] = useState(initialVoice.model);
  const [voiceLanguageDraft, setVoiceLanguageDraft] = useState(initialVoice.language);
  const [voiceBinaryDraft, setVoiceBinaryDraft] = useState(initialVoice.localBinary);
  const [voiceEnvVarDraft, setVoiceEnvVarDraft] = useState(initialVoice.apiKeyEnvVar);
  const [customMode, setCustomMode] = useState<VoiceCustomModeState>(() =>
    buildInitialCustomMode(initialVoice)
  );
  const [voiceSaving, setVoiceSaving] = useState(false);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [voiceSaved, setVoiceSaved] = useState(false);

  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSyncedVoiceJsonRef = useRef<string>(JSON.stringify(initialVoice));

  useEffect(() => {
    return () => {
      if (savedTimerRef.current) {
        clearTimeout(savedTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!settings.voice) return;
    const norm = normalizeVoiceSettings(settings.voice);
    const serialized = JSON.stringify(norm);
    if (serialized === lastSyncedVoiceJsonRef.current) return;
    lastSyncedVoiceJsonRef.current = serialized;

    const nextDefaults = buildInitialCustomMode(norm);
    setVoiceEnabledDraft(norm.enabled);
    setVoiceProviderDraft(norm.provider);
    setVoiceEndpointDraft(norm.endpoint);
    setVoiceModelDraft(norm.model);
    setVoiceLanguageDraft(norm.language);
    setVoiceBinaryDraft(norm.localBinary);
    setVoiceEnvVarDraft(norm.apiKeyEnvVar);
    setCustomMode((prev) => ({
      language:
        prev.language && norm.language === voiceLanguageDraft ? true : nextDefaults.language,
      model: prev.model && norm.model === voiceModelDraft ? true : nextDefaults.model,
      localBinary:
        prev.localBinary && norm.localBinary === voiceBinaryDraft ? true : nextDefaults.localBinary,
      endpoint:
        prev.endpoint && norm.endpoint === voiceEndpointDraft ? true : nextDefaults.endpoint,
      apiKeyEnvVar:
        prev.apiKeyEnvVar && norm.apiKeyEnvVar === voiceEnvVarDraft
          ? true
          : nextDefaults.apiKeyEnvVar
    }));
  }, [
    settings.voice,
    voiceBinaryDraft,
    voiceEndpointDraft,
    voiceEnvVarDraft,
    voiceLanguageDraft,
    voiceModelDraft
  ]);

  const cloudPresetId = useMemo(
    () => (customMode.endpoint ? VOICE_CUSTOM_OPTION : detectCloudSttPresetId(voiceEndpointDraft)),
    [customMode.endpoint, voiceEndpointDraft]
  );

  const languageOptions = useMemo(
    () => getVoiceLanguageOptions(voiceProviderDraft, isZhLocale),
    [voiceProviderDraft, isZhLocale]
  );
  const languagePresetValues = useMemo(
    () => languageOptions.map((o) => o.value).filter((v) => v !== VOICE_CUSTOM_OPTION),
    [languageOptions]
  );
  const languageSelectResolved = useMemo(() => {
    if (customMode.language) return { selectValue: VOICE_CUSTOM_OPTION, isCustom: true };
    return resolveSelectOrCustomValue(voiceLanguageDraft, languagePresetValues);
  }, [customMode.language, voiceLanguageDraft, languagePresetValues]);

  const modelOptions = useMemo(
    () => getVoiceModelOptions(voiceProviderDraft, cloudPresetId, isZhLocale),
    [voiceProviderDraft, cloudPresetId, isZhLocale]
  );
  const modelPresetValues = useMemo(
    () => modelOptions.map((o) => o.value).filter((v) => v !== VOICE_CUSTOM_OPTION),
    [modelOptions]
  );
  const modelSelectResolved = useMemo(() => {
    if (customMode.model) return { selectValue: VOICE_CUSTOM_OPTION, isCustom: true };
    return resolveSelectOrCustomValue(voiceModelDraft, modelPresetValues);
  }, [customMode.model, voiceModelDraft, modelPresetValues]);

  const localBinaryOptions = useMemo(() => getLocalWhisperBinaryOptions(isZhLocale), [isZhLocale]);
  const localBinaryPresetValues = useMemo(
    () => localBinaryOptions.map((o) => o.value).filter((v) => v !== VOICE_CUSTOM_OPTION),
    [localBinaryOptions]
  );
  const localBinarySelectResolved = useMemo(() => {
    if (customMode.localBinary) return { selectValue: VOICE_CUSTOM_OPTION, isCustom: true };
    return resolveSelectOrCustomValue(voiceBinaryDraft, localBinaryPresetValues);
  }, [customMode.localBinary, voiceBinaryDraft, localBinaryPresetValues]);

  const cloudPresetOptions = useMemo(() => getCloudSttPresetOptions(isZhLocale), [isZhLocale]);
  const apiKeyEnvOptions = useMemo(() => getVoiceApiKeyEnvOptions(isZhLocale), [isZhLocale]);
  const apiKeyEnvPresetValues = useMemo(
    () => apiKeyEnvOptions.map((o) => o.value).filter((v) => v !== VOICE_CUSTOM_OPTION),
    [apiKeyEnvOptions]
  );
  const apiKeyEnvSelectResolved = useMemo(() => {
    if (customMode.apiKeyEnvVar) return { selectValue: VOICE_CUSTOM_OPTION, isCustom: true };
    return resolveSelectOrCustomValue(voiceEnvVarDraft, apiKeyEnvPresetValues);
  }, [customMode.apiKeyEnvVar, voiceEnvVarDraft, apiKeyEnvPresetValues]);

  const webSpeechAvailable = useMemo(() => isWebSpeechSupported(), []);

  const markSavedTransient = () => {
    setVoiceSaved(true);
    if (savedTimerRef.current) {
      clearTimeout(savedTimerRef.current);
    }
    savedTimerRef.current = setTimeout(() => setVoiceSaved(false), 2000);
  };

  const handleSaveVoiceSettings = async (override?: Partial<DesktopVoiceSettings>) => {
    const nextEnabled = override?.enabled ?? voiceEnabledDraft;
    const nextProvider = override?.provider ?? voiceProviderDraft;
    const nextEndpoint = (override?.endpoint ?? voiceEndpointDraft).trim();
    const fallbackModel = nextProvider === "local-whisper" ? "base" : "whisper-1";
    const nextModel = (override?.model ?? voiceModelDraft).trim() || fallbackModel;
    const rawLang = (override?.language ?? voiceLanguageDraft).trim();
    const nextLang =
      nextProvider === "browser-speech" ? resolveBrowserSpeechLang(rawLang) : rawLang || "zh-CN";
    const rawBinary = (override?.localBinary ?? voiceBinaryDraft).trim();
    if (nextEnabled && nextProvider === "openai-compatible" && !nextEndpoint) {
      setVoiceEnabledDraft(false);
      setVoiceError(t("voiceTab.endpointRequired"));
      return;
    }
    if (nextEnabled && nextProvider === "local-whisper" && !rawBinary) {
      setVoiceEnabledDraft(false);
      setVoiceError(t("voiceTab.binaryRequired"));
      return;
    }
    const nextBinary = rawBinary || "whisper";
    const nextEnvVar = (override?.apiKeyEnvVar ?? voiceEnvVarDraft).trim();

    setVoiceSaving(true);
    setVoiceError(null);
    setVoiceSaved(false);
    try {
      const payload: DesktopVoiceSettings = {
        enabled: nextEnabled,
        provider: nextProvider,
        endpoint: nextEndpoint,
        model: nextModel,
        language: nextLang,
        localBinary: nextBinary,
        apiKeyEnvVar: nextEnvVar
      };
      await updateSettings({ voice: payload }, { throwOnError: true });
      lastSyncedVoiceJsonRef.current = JSON.stringify(payload);
      markSavedTransient();
    } catch (err) {
      if (override?.enabled !== undefined) {
        setVoiceEnabledDraft(normalizeVoiceSettings(settings.voice).enabled);
      }
      setVoiceError(err instanceof Error ? err.message : String(err));
    } finally {
      setVoiceSaving(false);
    }
  };

  const handleSwitchProvider = (nextProvider: VoiceSttProvider) => {
    const nextModel = resolveModelOnProviderSwitch(
      nextProvider,
      voiceModelDraft,
      voiceEndpointDraft
    );
    const nextLang =
      nextProvider === "browser-speech"
        ? resolveBrowserSpeechLang(voiceLanguageDraft)
        : voiceLanguageDraft;
    const nextCloudId = detectCloudSttPresetId(voiceEndpointDraft);
    const nextLangPresets = getVoiceLanguageOptions(nextProvider, isZhLocale)
      .map((o) => o.value)
      .filter((v) => v !== VOICE_CUSTOM_OPTION);
    const nextModelPresets = getVoiceModelOptions(nextProvider, nextCloudId, isZhLocale)
      .map((o) => o.value)
      .filter((v) => v !== VOICE_CUSTOM_OPTION);

    setVoiceProviderDraft(nextProvider);
    setVoiceModelDraft(nextModel);
    setVoiceLanguageDraft(nextLang);
    setVoiceError(null);
    setCustomMode((prev) => ({
      ...prev,
      language: resolveSelectOrCustomValue(nextLang, nextLangPresets).isCustom,
      model:
        nextProvider === "browser-speech"
          ? false
          : resolveSelectOrCustomValue(nextModel, nextModelPresets).isCustom
    }));

    if (
      nextProvider === "browser-speech" ||
      (nextProvider === "local-whisper" && voiceBinaryDraft.trim().length > 0) ||
      (nextProvider === "openai-compatible" && voiceEndpointDraft.trim().length > 0)
    ) {
      void handleSaveVoiceSettings({
        provider: nextProvider,
        model: nextModel,
        language: nextLang
      });
    }
  };

  const handleLanguageSelectChange = (next: string) => {
    setVoiceError(null);
    if (next === VOICE_CUSTOM_OPTION) {
      setCustomMode((prev) => ({ ...prev, language: true }));
      return;
    }
    setCustomMode((prev) => ({ ...prev, language: false }));
    setVoiceLanguageDraft(next);
    void handleSaveVoiceSettings({ language: next });
  };

  const handleModelSelectChange = (next: string) => {
    setVoiceError(null);
    if (next === VOICE_CUSTOM_OPTION) {
      setCustomMode((prev) => ({ ...prev, model: true }));
      return;
    }
    setCustomMode((prev) => ({ ...prev, model: false }));
    setVoiceModelDraft(next);
    void handleSaveVoiceSettings({ model: next });
  };

  const handleLocalBinarySelectChange = (next: string) => {
    setVoiceError(null);
    if (next === VOICE_CUSTOM_OPTION) {
      setCustomMode((prev) => ({ ...prev, localBinary: true }));
      return;
    }
    setCustomMode((prev) => ({ ...prev, localBinary: false }));
    setVoiceBinaryDraft(next);
    void handleSaveVoiceSettings({ localBinary: next });
  };

  const handleCloudPresetSelectChange = (nextId: string) => {
    setVoiceError(null);
    if (nextId === VOICE_CUSTOM_OPTION) {
      setCustomMode((prev) => ({ ...prev, endpoint: true }));
      return;
    }
    const matched = CLOUD_STT_PROVIDER_PRESETS.find((preset) => preset.id === nextId);
    if (!matched) return;
    setCustomMode((prev) => ({
      ...prev,
      endpoint: false,
      model: false,
      apiKeyEnvVar: false
    }));
    setVoiceEndpointDraft(matched.endpoint);
    setVoiceModelDraft(matched.defaultModel);
    setVoiceEnvVarDraft(matched.defaultEnvVar);
    void handleSaveVoiceSettings({
      endpoint: matched.endpoint,
      model: matched.defaultModel,
      apiKeyEnvVar: matched.defaultEnvVar
    });
  };

  const handleApiKeyEnvSelectChange = (next: string) => {
    setVoiceError(null);
    if (next === VOICE_CUSTOM_OPTION) {
      setCustomMode((prev) => ({ ...prev, apiKeyEnvVar: true }));
      return;
    }
    setCustomMode((prev) => ({ ...prev, apiKeyEnvVar: false }));
    setVoiceEnvVarDraft(next);
    void handleSaveVoiceSettings({ apiKeyEnvVar: next });
  };

  const hasOpenCustomInput =
    languageSelectResolved.isCustom ||
    (voiceProviderDraft !== "browser-speech" && modelSelectResolved.isCustom) ||
    (voiceProviderDraft === "local-whisper" && localBinarySelectResolved.isCustom) ||
    (voiceProviderDraft === "openai-compatible" &&
      (cloudPresetId === VOICE_CUSTOM_OPTION || apiKeyEnvSelectResolved.isCustom));

  return (
    <SettingSection
      id="sys-voice"
      title={t("voiceTab.sectionTitle")}
      description={t("voiceTab.sectionDesc")}
    >
      <SettingRow
        icon={<Mic className="h-4 w-4 text-[var(--accent-primary)]" />}
        title={t("voiceTab.enableTitle")}
        description={t("voiceTab.enableDesc")}
        control={
          <ToggleSwitch
            checked={voiceEnabledDraft}
            label="Enable voice dictation"
            onChange={(next) => {
              if (next && voiceProviderDraft === "openai-compatible" && !voiceEndpointDraft.trim()) {
                setVoiceEnabledDraft(false);
                setVoiceError(t("voiceTab.endpointRequired"));
                return;
              }
              if (next && voiceProviderDraft === "local-whisper" && !voiceBinaryDraft.trim()) {
                setVoiceEnabledDraft(false);
                setVoiceError(t("voiceTab.binaryRequired"));
                return;
              }
              setVoiceEnabledDraft(next);
              void handleSaveVoiceSettings({ enabled: next });
            }}
          />
        }
      />

      <SettingRow
        title={t("voiceTab.providerTitle")}
        control={
          <SegmentedControl<VoiceSttProvider>
            value={voiceProviderDraft}
            onChange={handleSwitchProvider}
            options={[
              { value: "browser-speech", label: t("voiceTab.providerBrowser") },
              { value: "local-whisper", label: t("voiceTab.providerWhisper") },
              { value: "openai-compatible", label: t("voiceTab.providerCloud") }
            ]}
          />
        }
      />

      {voiceProviderDraft === "browser-speech" && !webSpeechAvailable && (
        <div
          data-testid="voice-webspeech-hint"
          className="flex flex-wrap items-center justify-between gap-2 bg-[var(--status-warn-soft)]/55 px-4.5 py-2.5 text-[11.5px] text-[var(--text-secondary)]"
        >
          <span className="inline-flex items-center gap-1.5">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[var(--status-warn)]" />
            <span>{t("voiceTab.electronWebSpeechNotice")}</span>
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => handleSwitchProvider("local-whisper")}
              className="rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]"
            >
              {t("voiceTab.useLocalWhisper")}
            </button>
            <button
              type="button"
              onClick={() => handleSwitchProvider("openai-compatible")}
              className="rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]"
            >
              {t("voiceTab.useCloudStt")}
            </button>
          </div>
        </div>
      )}

      {voiceProviderDraft === "openai-compatible" && (
        <>
          <SettingRow
            title={t("voiceTab.cloudPresetTitle")}
            description={
              <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
                <span className="min-w-0 max-w-full truncate font-mono text-[11px] text-[var(--text-muted)]">
                  {voiceEndpointDraft || "https://api.openai.com/v1/audio/transcriptions"}
                </span>
                {cloudPresetId !== VOICE_CUSTOM_OPTION && (
                  <button
                    type="button"
                    onClick={() => setCustomMode((prev) => ({ ...prev, endpoint: true }))}
                    className="text-[11px] font-medium text-[var(--accent-primary)] hover:underline"
                  >
                    {t("voiceTab.customUrlBtn")}
                  </button>
                )}
              </div>
            }
            control={
              <SelectControl<string>
                value={cloudPresetId}
                options={cloudPresetOptions}
                onChange={handleCloudPresetSelectChange}
                className="w-full min-w-0 max-w-full sm:w-[230px]"
                ariaLabel={t("voiceTab.cloudPresetTitle")}
                dataTestId="voice-cloud-preset-select"
              />
            }
          />
          {cloudPresetId === VOICE_CUSTOM_OPTION && (
            <div className="bg-[var(--bg-canvas)]/45 px-4.5 py-2.5">
              <label className="mb-1 block text-[11.5px] font-medium text-[var(--text-secondary)]">
                {t("voiceTab.customUrlLabel")}
              </label>
              <input
                type="text"
                data-testid="voice-endpoint-input"
                value={voiceEndpointDraft}
                onChange={(e) => setVoiceEndpointDraft(e.target.value)}
                placeholder="https://api.openai.com/v1/audio/transcriptions"
                className="h-8 w-full rounded-lg border border-[var(--border-strong)]/80 bg-[var(--bg-input)] px-3 font-mono text-[12px] text-[var(--text-primary)] outline-none transition-all focus:border-[var(--accent-primary)] focus:ring-2 focus:ring-[var(--accent-soft)]"
              />
            </div>
          )}
        </>
      )}

      <SettingRow
        title={t("voiceTab.languageTitle")}
        description={
          voiceProviderDraft === "browser-speech"
            ? t("voiceTab.languageDescWebSpeech")
            : t("voiceTab.languageDescStt")
        }
        control={
          <SelectControl<string>
            value={languageSelectResolved.selectValue}
            options={languageOptions}
            onChange={handleLanguageSelectChange}
            className="w-full min-w-0 max-w-full sm:w-[230px]"
            searchable
            ariaLabel={t("voiceTab.languageTitle")}
            dataTestId="voice-language-select"
          />
        }
      />
      {languageSelectResolved.isCustom && (
        <div className="bg-[var(--bg-canvas)]/45 px-4.5 py-2.5">
          <label className="mb-1 block text-[11.5px] font-medium text-[var(--text-secondary)]">
            {t("voiceTab.customLangLabel")}
          </label>
          <input
            type="text"
            data-testid="voice-language-input"
            value={voiceLanguageDraft}
            onChange={(e) => setVoiceLanguageDraft(e.target.value)}
            placeholder={voiceProviderDraft === "browser-speech" ? "zh-CN / en-US" : "zh-CN / en-US / auto"}
            className="h-8 w-full rounded-lg border border-[var(--border-strong)]/80 bg-[var(--bg-input)] px-3 font-mono text-[12px] text-[var(--text-primary)] outline-none transition-all focus:border-[var(--accent-primary)] focus:ring-2 focus:ring-[var(--accent-soft)]"
          />
        </div>
      )}

      {voiceProviderDraft !== "browser-speech" && (
        <>
          <SettingRow
            title={voiceProviderDraft === "local-whisper" ? t("voiceTab.whisperModelTitle") : t("voiceTab.sttModelTitle")}
            description={
              voiceProviderDraft === "local-whisper"
                ? t("voiceTab.whisperModelDesc")
                : t("voiceTab.sttModelDesc")
            }
            control={
              <SelectControl<string>
                value={modelSelectResolved.selectValue}
                options={modelOptions}
                onChange={handleModelSelectChange}
                className="w-full min-w-0 max-w-full sm:w-[230px]"
                mono
                ariaLabel={t("voiceTab.sttModelTitle")}
                dataTestId="voice-model-select"
              />
            }
          />
          {modelSelectResolved.isCustom && (
            <div className="bg-[var(--bg-canvas)]/45 px-4.5 py-2.5">
              <label className="mb-1 block text-[11.5px] font-medium text-[var(--text-secondary)]">
                {t("voiceTab.customModelLabel")}
              </label>
              <input
                type="text"
                data-testid="voice-model-input"
                value={voiceModelDraft}
                onChange={(e) => setVoiceModelDraft(e.target.value)}
                placeholder={voiceProviderDraft === "local-whisper" ? "base / small" : "whisper-1"}
                className="h-8 w-full rounded-lg border border-[var(--border-strong)]/80 bg-[var(--bg-input)] px-3 font-mono text-[12px] text-[var(--text-primary)] outline-none transition-all focus:border-[var(--accent-primary)] focus:ring-2 focus:ring-[var(--accent-soft)]"
              />
            </div>
          )}
        </>
      )}

      {voiceProviderDraft === "local-whisper" && (
        <>
          <SettingRow
            title={t("voiceTab.localBinaryTitle")}
            description={t("voiceTab.localBinaryDesc")}
            control={
              <SelectControl<string>
                value={localBinarySelectResolved.selectValue}
                options={localBinaryOptions}
                onChange={handleLocalBinarySelectChange}
                className="w-full min-w-0 max-w-full sm:w-[230px]"
                mono
                ariaLabel={t("voiceTab.localBinaryTitle")}
                dataTestId="voice-local-binary-select"
              />
            }
          />
          {localBinarySelectResolved.isCustom && (
            <div className="bg-[var(--bg-canvas)]/45 px-4.5 py-2.5">
              <label className="mb-1 block text-[11.5px] font-medium text-[var(--text-secondary)]">
                {t("voiceTab.customBinaryLabel")}
              </label>
              <input
                type="text"
                data-testid="voice-local-binary-input"
                value={voiceBinaryDraft}
                onChange={(e) => setVoiceBinaryDraft(e.target.value)}
                placeholder="whisper / whisper-cli"
                className="h-8 w-full rounded-lg border border-[var(--border-strong)]/80 bg-[var(--bg-input)] px-3 font-mono text-[12px] text-[var(--text-primary)] outline-none transition-all focus:border-[var(--accent-primary)] focus:ring-2 focus:ring-[var(--accent-soft)]"
              />
            </div>
          )}
        </>
      )}

      {voiceProviderDraft === "openai-compatible" && (
        <>
          <SettingRow
            title={t("voiceTab.apiKeyEnvTitle")}
            description={t("voiceTab.apiKeyEnvDesc")}
            control={
              <SelectControl<string>
                value={apiKeyEnvSelectResolved.selectValue}
                options={apiKeyEnvOptions}
                onChange={handleApiKeyEnvSelectChange}
                className="w-full min-w-0 max-w-full sm:w-[230px]"
                mono
                ariaLabel={t("voiceTab.apiKeyEnvTitle")}
                dataTestId="voice-apikey-envvar-select"
              />
            }
          />
          {apiKeyEnvSelectResolved.isCustom && (
            <div className="bg-[var(--bg-canvas)]/45 px-4.5 py-2.5">
              <label className="mb-1 block text-[11.5px] font-medium text-[var(--text-secondary)]">
                {t("voiceTab.customApiKeyEnvLabel")}
              </label>
              <input
                type="text"
                data-testid="voice-apikey-envvar-input"
                value={voiceEnvVarDraft}
                onChange={(e) => setVoiceEnvVarDraft(e.target.value)}
                placeholder="OPENAI_API_KEY"
                className="h-8 w-full rounded-lg border border-[var(--border-strong)]/80 bg-[var(--bg-input)] px-3 font-mono text-[12px] text-[var(--text-primary)] outline-none transition-all focus:border-[var(--accent-primary)] focus:ring-2 focus:ring-[var(--accent-soft)]"
              />
            </div>
          )}
        </>
      )}

      <div className="space-y-2.5 bg-[var(--bg-canvas)]/40 px-4.5 py-3">
        {voiceError && (
          <div
            data-testid="system-voice-error"
            className="rounded-lg border border-[var(--status-danger)]/40 bg-[var(--status-danger)]/10 px-3 py-2 text-[12px] text-[var(--status-danger)]"
          >
            {voiceError}
          </div>
        )}
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-[var(--text-muted)]">
          <span>
            {hasOpenCustomInput ? t("voiceTab.hintCustomOpen") : t("voiceTab.hintAutoSave")}
          </span>
          <button
            type="button"
            data-testid="system-voice-save-btn"
            disabled={voiceSaving}
            onClick={() => void handleSaveVoiceSettings()}
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] px-3 text-[12px] font-medium text-[var(--accent-primary)] hover:bg-[var(--accent-primary)]/15 disabled:opacity-50"
          >
            {voiceSaving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            <span>{voiceSaved ? t("voiceTab.saved") : t("voiceTab.saveBtn")}</span>
          </button>
        </div>
      </div>
    </SettingSection>
  );
};
