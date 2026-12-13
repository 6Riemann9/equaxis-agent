import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Loader2, RefreshCw, Square, Volume2 } from "lucide-react";
import type { DesktopTtsSettings } from "@shared/protocol";
import { useT } from "../../lib/i18n";
import {
  desktopTtsPlayer,
  fetchTtsVoices,
  type TtsVoiceOption,
  useTtsPlayerSnapshot
} from "../../lib/tts-player";
import { sanitizeUserFacingError } from "../../lib/sanitize-notice";
import { DEFAULT_CLIENT_TTS_SETTINGS, normalizeTtsSettings } from "../../lib/tts-text-splitter";
import { useDesktopStore } from "../../store/useDesktopStore";
import {
  SegmentedControl,
  SelectControl,
  SettingRow,
  SettingSection,
  ToggleSwitch
} from "./SettingsPrimitives";

type CloneMode = "icl" | "xvec";

const PREVIEW_SPEECH_ID = "settings-tts-preview";

/**
 * 「语音」设置页的朗读与本地 TTS 组件：
 * 管理本机 Qwen3-TTS 流式服务端点、音色列表拉取、ICL/X-Vector 模式、表现力温度与即时试听。
 */
export const VoiceTtsSettingsSection: React.FC = () => {
  const settings = useDesktopStore((s) => s.settings);
  const updateSettings = useDesktopStore((s) => s.updateSettings);
  const t = useT(settings.appearance.locale);
  const ttsSnap = useTtsPlayerSnapshot();

  const initialTts = useMemo(() => normalizeTtsSettings(settings.tts), [settings.tts]);
  const [enabledDraft, setEnabledDraft] = useState(initialTts.enabled);
  const [autoReadDraft, setAutoReadDraft] = useState(initialTts.autoRead);
  const [endpointDraft, setEndpointDraft] = useState(initialTts.endpoint);
  const [voiceDraft, setVoiceDraft] = useState(initialTts.voice);
  const [useIclDraft, setUseIclDraft] = useState(initialTts.useIcl);
  const [temperatureDraft, setTemperatureDraft] = useState(initialTts.temperature);

  const [voices, setVoices] = useState<TtsVoiceOption[]>([]);
  const [loadingVoices, setLoadingVoices] = useState(false);
  const [voicesStatus, setVoicesStatus] = useState<"idle" | "ok" | "error">("idle");
  const [voicesError, setVoicesError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const voicesRequest = useRef(0);
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tempDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSyncedJsonRef = useRef<string>(JSON.stringify(initialTts));

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
      if (tempDebounceRef.current) clearTimeout(tempDebounceRef.current);
    };
  }, []);

  useEffect(() => {
    if (!settings.tts) return;
    const norm = normalizeTtsSettings(settings.tts);
    const serialized = JSON.stringify(norm);
    if (serialized === lastSyncedJsonRef.current) return;
    lastSyncedJsonRef.current = serialized;
    setEnabledDraft(norm.enabled);
    setAutoReadDraft(norm.autoRead);
    setEndpointDraft(norm.endpoint);
    setVoiceDraft(norm.voice);
    setUseIclDraft(norm.useIcl);
    setTemperatureDraft(norm.temperature);
  }, [settings.tts]);

  const loadVoices = useCallback(async (targetEndpoint: string) => {
    const cleanEndpoint = targetEndpoint.trim().replace(/\/+$/, "");
    if (!cleanEndpoint) return;
    const request = ++voicesRequest.current;
    setLoadingVoices(true);
    setVoicesError(null);
    setVoicesStatus("idle");
    try {
      const res = await fetchTtsVoices(cleanEndpoint);
      if (!mountedRef.current || request !== voicesRequest.current) return;
      setVoices(res.voices);
      setVoicesStatus("ok");
    } catch (err) {
      if (!mountedRef.current || request !== voicesRequest.current) return;
      setVoicesStatus("error");
      setVoicesError(sanitizeUserFacingError(err));
    } finally {
      if (mountedRef.current && request === voicesRequest.current) {
        setLoadingVoices(false);
      }
    }
  }, []);

  useEffect(() => {
    // Never contact a half-typed address. Refresh explicitly or after saving.
    voicesRequest.current++;
    setVoices([]);
    setVoicesError(null);
    setVoicesStatus("idle");
    setLoadingVoices(false);
    if (enabledDraft && endpointDraft === initialTts.endpoint) {
      void loadVoices(initialTts.endpoint);
    }
  }, [enabledDraft, endpointDraft, initialTts.endpoint, loadVoices]);

  const markSaved = () => {
    setSaved(true);
    if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
    savedTimerRef.current = setTimeout(() => setSaved(false), 2000);
  };

  const handleSaveTts = async (override?: Partial<DesktopTtsSettings>) => {
    const nextEnabled = override?.enabled ?? enabledDraft;
    const nextAutoRead = override?.autoRead ?? autoReadDraft;
    const nextEndpoint = (override?.endpoint ?? endpointDraft).trim().replace(/\/+$/, "");
    const nextVoice = (override?.voice ?? voiceDraft).trim() || "小e";
    const nextUseIcl = override?.useIcl ?? useIclDraft;
    const nextTemp = override?.temperature ?? temperatureDraft;

    if (nextEnabled && !nextEndpoint) {
      setSaveError(t("ttsTab.endpointRequired"));
      return;
    }

    setSaving(true);
    setSaveError(null);
    setSaved(false);
    try {
      const payload: DesktopTtsSettings = {
        enabled: nextEnabled,
        autoRead: nextAutoRead,
        endpoint: nextEndpoint,
        voice: nextVoice,
        useIcl: nextUseIcl,
        temperature: Math.round(Math.max(0.2, Math.min(1.5, nextTemp)) * 100) / 100
      };
      await updateSettings({ tts: payload }, { throwOnError: true });
      lastSyncedJsonRef.current = JSON.stringify(payload);
      markSaved();
      if (!nextEnabled || !nextAutoRead) {
        desktopTtsPlayer.stop(true);
      }
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) {
        setSaving(false);
      }
    }
  };

  const voiceOptions = useMemo(() => {
    const list = voices.map((v) => ({
      value: v.id,
      label: `${v.name}${v.hasIcl ? " [ICL]" : " [X-Vec]"}`
    }));
    const current = voiceDraft || "小e";
    if (!list.some((item) => item.value === current)) {
      list.unshift({ value: current, label: current });
    }
    return list;
  }, [voices, voiceDraft]);

  const isPreviewing = ttsSnap.status !== "idle" && ttsSnap.activeSpeechId === PREVIEW_SPEECH_ID;
  const activeError = saveError || ttsSnap.lastError;

  return (
    <SettingSection
      id="sys-tts"
      title={t("ttsTab.sectionTitle")}
      description={t("ttsTab.sectionDesc")}
      action={
        voicesStatus === "ok" ? (
          <span className="rounded-md bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--accent-primary)]">
            {t("ttsTab.voicesConnected", { count: voices.length })}
          </span>
        ) : null
      }
    >
      <SettingRow
        title={t("ttsTab.enableTitle")}
        description={t("ttsTab.enableDesc")}
        icon={<Volume2 className="h-4 w-4" />}
        control={
          <ToggleSwitch
            checked={enabledDraft}
            label={t("ttsTab.enableTitle")}
            onChange={(next) => {
              setEnabledDraft(next);
              void handleSaveTts({ enabled: next });
            }}
          />
        }
      />

      <SettingRow
        title={t("ttsTab.autoReadTitle")}
        description={t("ttsTab.autoReadDesc")}
        indented
        control={
          <ToggleSwitch
            checked={autoReadDraft}
            disabled={!enabledDraft}
            label={t("ttsTab.autoReadTitle")}
            onChange={(next) => {
              setAutoReadDraft(next);
              void handleSaveTts({ autoRead: next });
            }}
          />
        }
      />

      <SettingRow
        title={t("ttsTab.endpointTitle")}
        description={voicesStatus === "error" && voicesError ? (
          <span role="status" title={voicesError} className="text-[var(--status-warn)]">
            {t("ttsTab.voicesOffline")}
          </span>
        ) : t("ttsTab.endpointDesc")}
        control={
          <div className="flex max-w-full flex-wrap items-center gap-2">
            <input
              type="text"
              data-testid="tts-endpoint-input"
              aria-label={t("ttsTab.endpointTitle")}
              value={endpointDraft}
              onChange={(e) => setEndpointDraft(e.target.value)}
              placeholder={DEFAULT_CLIENT_TTS_SETTINGS.endpoint}
              className="h-8 w-[210px] rounded-lg border border-[var(--border-strong)]/80 bg-[var(--bg-input)] px-3 font-mono text-[12px] text-[var(--text-primary)] outline-none transition-all focus:border-[var(--accent-primary)] focus:ring-2 focus:ring-[var(--accent-soft)]"
            />
            <button
              type="button"
              data-testid="tts-refresh-voices-btn"
              disabled={loadingVoices || !endpointDraft.trim()}
              aria-label={t("ttsTab.refreshVoicesBtn")}
              onClick={() => void loadVoices(endpointDraft)}
              className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-[11.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loadingVoices ? "animate-spin" : ""}`} />
              <span>{t("ttsTab.refreshVoicesBtn")}</span>
            </button>
          </div>
        }
      />

      <SettingRow
        title={t("ttsTab.voiceTitle")}
        description={t("ttsTab.voiceDesc")}
        control={
          <SelectControl<string>
            value={voiceDraft}
            options={voiceOptions}
            disabled={!enabledDraft}
            searchable
            className="min-w-[230px]"
            ariaLabel={t("ttsTab.voiceTitle")}
            dataTestId="tts-voice-select"
            onChange={(nextVoice) => {
              setVoiceDraft(nextVoice);
              void handleSaveTts({ voice: nextVoice });
            }}
          />
        }
      />

      <SettingRow
        title={t("ttsTab.cloneModeTitle")}
        description={t("ttsTab.cloneModeDesc")}
        control={
          <SegmentedControl<CloneMode>
            value={useIclDraft ? "icl" : "xvec"}
            disabled={!enabledDraft}
            options={[
              { value: "icl", label: t("ttsTab.modeIcl") },
              { value: "xvec", label: t("ttsTab.modeXvec") }
            ]}
            onChange={(mode) => {
              const nextIcl = mode === "icl";
              setUseIclDraft(nextIcl);
              void handleSaveTts({ useIcl: nextIcl });
            }}
          />
        }
      />

      <SettingRow
        title={t("ttsTab.tempTitle")}
        description={t("ttsTab.tempDesc")}
        control={
          <div className="flex items-center gap-2.5">
            <input
              type="range"
              data-testid="tts-temperature-slider"
              aria-label={t("ttsTab.tempTitle")}
              min="0.60"
              max="1.25"
              step="0.05"
              disabled={!enabledDraft}
              value={temperatureDraft}
              onChange={(e) => {
                const nextTemp = Number(e.target.value);
                setTemperatureDraft(nextTemp);
                if (tempDebounceRef.current) clearTimeout(tempDebounceRef.current);
                tempDebounceRef.current = setTimeout(() => {
                  void handleSaveTts({ temperature: nextTemp });
                }, 180);
              }}
              className="w-32 cursor-pointer accent-[var(--accent-primary)] disabled:opacity-45"
            />
            <span className="w-10 text-right font-mono text-[12px] text-[var(--text-primary)] tabular-nums">
              {temperatureDraft.toFixed(2)}
            </span>
          </div>
        }
      />

      <div className="space-y-2.5 bg-[var(--bg-canvas)]/40 px-4.5 py-3">
        {activeError && (
          <div
            data-testid="tts-error-banner"
            className="rounded-lg border border-[var(--status-danger)]/40 bg-[var(--status-danger)]/10 px-3 py-2 text-[12px] text-[var(--status-danger)]"
          >
            {activeError}
          </div>
        )}
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-[var(--text-muted)]">
          <span>{t("ttsTab.hint")}</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="tts-preview-btn"
              disabled={!enabledDraft && !isPreviewing}
              onClick={() => {
                if (isPreviewing) {
                  desktopTtsPlayer.stop(true);
                } else {
                  desktopTtsPlayer.speakText(
                    t("ttsTab.previewSample"),
                    {
                      enabled: enabledDraft,
                      autoRead: autoReadDraft,
                      endpoint: endpointDraft,
                      voice: voiceDraft,
                      useIcl: useIclDraft,
                      temperature: temperatureDraft
                    },
                    { speechId: PREVIEW_SPEECH_ID, interrupt: true }
                  );
                }
              }}
              className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-45"
            >
              {isPreviewing ? (
                <Square className="h-3 w-3 fill-current text-[var(--accent-primary)]" />
              ) : (
                <Volume2 className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
              )}
              <span>{isPreviewing ? t("ttsTab.stopPreviewBtn") : t("ttsTab.previewBtn")}</span>
            </button>

            <button
              type="button"
              data-testid="tts-save-btn"
              disabled={saving}
              onClick={() => void handleSaveTts()}
              className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] px-3 text-[12px] font-medium text-[var(--accent-primary)] hover:bg-[var(--accent-primary)]/15 disabled:opacity-50"
            >
              {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              <span>{saved ? t("ttsTab.saved") : t("ttsTab.saveBtn")}</span>
            </button>
          </div>
        </div>
      </div>
    </SettingSection>
  );
};
