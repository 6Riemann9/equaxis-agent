import React, { useEffect, useMemo, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { EqIcon } from "../EquaxisIcons";
import { formatShortcutForDisplay } from "@shared/shortcuts";
import { getDesktopClient } from "../../lib/client";
import { useT, type Locale } from "../../lib/i18n";
import { desktopTtsPlayer, useTtsPlayerSnapshot } from "../../lib/tts-player";
import { normalizeTtsSettings } from "../../lib/tts-text-splitter";
import {
  appendDictationTranscript,
  arrayBufferToBase64,
  formatVoiceErrorMessage,
  getSpeechRecognitionCtor,
  normalizeVoiceSettings,
  pickSupportedRecordingMimeType,
  resolveBrowserSpeechLang,
  resolveDictationStrategy,
  type SpeechRecognitionLike
} from "../../lib/voice-dictation";
import { useDesktopStore } from "../../store/useDesktopStore";

export type VoiceDictationState = "idle" | "listening" | "transcribing";

function resolveVoiceUiLocale(locale?: Locale, legacyIsZh?: boolean): Locale | undefined {
  if (locale) return locale;
  if (legacyIsZh === true) return "zh";
  if (legacyIsZh === false) return "en";
  return undefined;
}

export interface UseVoiceDictationOptions extends Partial<{ isZh: boolean }> {
  containerRef: React.RefObject<HTMLDivElement | null>;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  locale?: Locale;
  sessionId?: string;
}

/** 管理语音听写（Web Speech API 与 MediaRecorder 回退）状态与全局快捷键监听 */
export function useVoiceDictation({
  containerRef,
  textareaRef,
  locale,
  isZh,
  sessionId
}: UseVoiceDictationOptions) {
  const t = useT(resolveVoiceUiLocale(locale, isZh));
  const settings = useDesktopStore((s) => s.settings);
  const openSettingsAt = useDesktopStore((s) => s.openSettingsAt);

  const [voiceState, setVoiceState] = useState<VoiceDictationState>("idle");
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const toggleVoiceRef = useRef<() => Promise<void>>(async () => undefined);
  const voiceSettings = useMemo(() => normalizeVoiceSettings(settings.voice), [settings.voice]);

  const appendTranscriptToDraft = (rawText: string, boundSessionId?: string) => {
    const st = useDesktopStore.getState();
    const effectiveId = boundSessionId ?? st.activeSessionId;
    const isExt = Boolean(boundSessionId && boundSessionId !== st.activeSessionId);
    const targetArg = isExt && effectiveId ? effectiveId : undefined;
    const curDraft =
      isExt && effectiveId ? st.composerDraftsBySession?.[effectiveId] ?? "" : st.composerDraft;
    st.setComposerDraft(appendDictationTranscript(curDraft, rawText), targetArg);
  };

  const stopMediaResources = () => {
    const rec = mediaRecorderRef.current;
    if (rec) {
      rec.ondataavailable = null;
      rec.onerror = null;
      rec.onstop = null;
      mediaRecorderRef.current = null;
    }
    if (mediaStreamRef.current) {
      for (const track of mediaStreamRef.current.getTracks()) {
        try {
          track.stop();
        } catch {
          // catch-ok: 媒体轨道可能已被释放，尽力停止并继续清理剩余轨道
        }
      }
      mediaStreamRef.current = null;
    }
  };

  const stopVoiceDictation = () => {
    if (recognitionRef.current) {
      try {
        recognitionRef.current.stop();
      } catch {
        // catch-ok: 语音识别未启动或已结束时 stop() 可能抛异常，随后清空引用
      }
      recognitionRef.current = null;
    }
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
      try {
        mediaRecorderRef.current.stop();
      } catch {
        stopMediaResources();
        setVoiceState("idle");
      }
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const rec = recognitionRef.current;
      if (rec) {
        rec.onresult = null;
        rec.onerror = null;
        rec.onend = null;
        try {
          rec.abort?.();
        } catch {
          // catch-ok: 组件卸载时识别实例可能已结束，尽力中止即可
        }
        recognitionRef.current = null;
      }
      const mediaRec = mediaRecorderRef.current;
      if (mediaRec) {
        mediaRec.ondataavailable = null;
        mediaRec.onerror = null;
        mediaRec.onstop = null;
        if (mediaRec.state !== "inactive") {
          try {
            mediaRec.stop();
          } catch {
            // catch-ok: 组件卸载时录音器可能已竞态停用，后续会统一释放媒体资源
          }
        }
      }
      stopMediaResources();
    };
  }, []);

  const handleToggleVoiceDictation = async () => {
    setVoiceError(null);
    if (voiceState === "transcribing") return;
    if (voiceState === "listening") {
      stopVoiceDictation();
      return;
    }

    const strategy = resolveDictationStrategy(voiceSettings);
    if (strategy === "disabled") {
      setVoiceError(t("ccs.voice.disabled"));
      return;
    }
    if (strategy === "unsupported") {
      setVoiceError(
        voiceSettings.provider === "browser-speech"
          ? t("ccs.voice.webSpeechUnavailableHint")
          : t("ccs.voice.micUnavailable")
      );
      return;
    }

    const boundSessionId = sessionId;

    if (strategy === "browser-speech") {
      const Ctor = getSpeechRecognitionCtor();
      if (!Ctor) {
        setVoiceError(t("ccs.voice.webSpeechUnavailable"));
        return;
      }
      const recognition = new Ctor();
      recognition.lang = resolveBrowserSpeechLang(voiceSettings.language);
      recognition.continuous = true;
      recognition.interimResults = false;
      recognition.onresult = (event) => {
        if (!mountedRef.current) return;
        const parts: string[] = [];
        for (let i = event.resultIndex; i < event.results.length; i += 1) {
          const item = event.results[i];
          if (item?.isFinal && item[0]?.transcript) {
            parts.push(item[0].transcript);
          }
        }
        const chunk = parts.join(" ").trim();
        if (chunk) {
          appendTranscriptToDraft(chunk, boundSessionId);
        }
      };
      recognition.onerror = (ev) => {
        recognitionRef.current = null;
        if (!mountedRef.current) return;
        setVoiceError(
          ev?.error
            ? t("ccs.voice.recognitionError", { error: ev.error })
            : t("ccs.voice.recognitionInterrupted")
        );
        setVoiceState("idle");
      };
      recognition.onend = () => {
        recognitionRef.current = null;
        if (!mountedRef.current) return;
        setVoiceState("idle");
      };
      try {
        recognitionRef.current = recognition;
        setVoiceState("listening");
        recognition.start();
      } catch (err) {
        recognitionRef.current = null;
        setVoiceState("idle");
        setVoiceError(err instanceof Error ? err.message : String(err));
      }
      return;
    }

    // MediaRecorder 回退路径 -> 调用桌面端安全 STT RPC
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!mountedRef.current) {
        for (const track of stream.getTracks()) {
          try {
            track.stop();
          } catch {
            // catch-ok: 组件已卸载，尽力停止刚获取的音频轨道并继续清理剩余轨道
          }
        }
        return;
      }
      const mimeType = pickSupportedRecordingMimeType();
      const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      mediaStreamRef.current = stream;
      mediaRecorderRef.current = recorder;
      audioChunksRef.current = [];

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          audioChunksRef.current.push(ev.data);
        }
      };
      recorder.onerror = () => {
        stopMediaResources();
        if (!mountedRef.current) return;
        setVoiceState("idle");
        setVoiceError(t("ccs.voice.recordingError"));
      };
      recorder.onstop = () => {
        const chunks = audioChunksRef.current.slice();
        audioChunksRef.current = [];
        const finalMime = recorder.mimeType || mimeType || "audio/webm";
        stopMediaResources();
        if (!mountedRef.current) return;

        if (chunks.length === 0) {
          setVoiceState("idle");
          return;
        }
        setVoiceState("transcribing");
        const blob = new Blob(chunks, { type: finalMime });
        void blob
          .arrayBuffer()
          .then(async (buf) => {
            const res = await getDesktopClient().settingsVoiceTranscribe({
              audioBase64: arrayBufferToBase64(buf),
              mimeType: finalMime,
              language: voiceSettings.language
            });
            if (!mountedRef.current) return;
            if (!res.ok) {
              setVoiceError(
                formatVoiceErrorMessage(res.error) || t("ccs.voice.transcribeFailed")
              );
            } else if (res.text.trim()) {
              appendTranscriptToDraft(res.text, boundSessionId);
              window.requestAnimationFrame(() => textareaRef.current?.focus());
            } else {
              setVoiceError(t("ccs.voice.noSpeechDetected"));
            }
          })
          .catch((err) => {
            if (!mountedRef.current) return;
            setVoiceError(formatVoiceErrorMessage(err) || t("ccs.voice.transcribeFailed"));
          })
          .finally(() => {
            if (mountedRef.current) {
              setVoiceState("idle");
            }
          });
      };

      setVoiceState("listening");
      recorder.start();
    } catch (err) {
      stopMediaResources();
      if (!mountedRef.current) return;
      setVoiceState("idle");
      setVoiceError(formatVoiceErrorMessage(err) || t("ccs.voice.recordingError"));
    }
  };

  toggleVoiceRef.current = handleToggleVoiceDictation;

  useEffect(() => {
    const onShortcutToggle = () => {
      if (!containerRef.current || containerRef.current.offsetParent === null) return;
      const activeEl = document.activeElement;
      const hasFocus = Boolean(activeEl && containerRef.current.contains(activeEl));
      if (!hasFocus) {
        if (activeEl instanceof Element && activeEl.closest("[data-composer-root='true']")) {
          return;
        }
        const curActiveId = useDesktopStore.getState().activeSessionId;
        if (sessionId && curActiveId && sessionId !== curActiveId) {
          return;
        }
      }
      void toggleVoiceRef.current();
    };
    window.addEventListener("equaxis:toggle-voice-dictation", onShortcutToggle);
    return () => window.removeEventListener("equaxis:toggle-voice-dictation", onShortcutToggle);
  }, [containerRef, sessionId]);

  return {
    voiceEnabled: voiceSettings.enabled,
    voiceState,
    voiceError,
    shortcutDisplay: formatShortcutForDisplay(
      settings.shortcuts.toggleVoiceDictation || "Mod+Shift+M"
    ),
    clearVoiceError: () => setVoiceError(null),
    openVoiceSettings: () => {
      setVoiceError(null);
      openSettingsAt("voice");
    },
    toggleVoiceDictation: handleToggleVoiceDictation
  };
}

/** 输入框右侧语音听写按钮 */
export const ComposerVoiceButton: React.FC<{
  voiceState: VoiceDictationState;
  shortcutDisplay: string;
  locale?: Locale;
  onToggle: () => void;
} & Partial<{ isZh: boolean }>> = ({ voiceState, shortcutDisplay, locale, isZh, onToggle }) => {
  const t = useT(resolveVoiceUiLocale(locale, isZh));
  const stateLabel =
    voiceState === "listening"
      ? t("a11y.stopVoiceDictation")
      : voiceState === "transcribing"
        ? t("a11y.transcribingSpeech")
        : t("a11y.voiceDictation");

  return (
    <button
      type="button"
      data-testid="composer-voice-btn"
      onClick={onToggle}
      disabled={voiceState === "transcribing"}
      aria-pressed={voiceState === "listening"}
      aria-label={stateLabel}
      title={
        voiceState === "listening" || voiceState === "transcribing"
          ? stateLabel
          : `${stateLabel} (${shortcutDisplay})`
      }
      className={`relative flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-colors ${
        voiceState === "listening"
          ? "bg-[var(--status-danger-soft)] text-[var(--status-danger)] ring-1 ring-[var(--status-danger)]/45"
          : voiceState === "transcribing"
            ? "bg-[var(--accent-soft)] text-[var(--accent-primary)]"
            : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      }`}
    >
      {voiceState === "transcribing" ? (
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
      ) : voiceState === "listening" ? (
        <>
          <EqIcon name="mic-off" size={14} className="h-3.5 w-3.5" />
          <span className="absolute top-1 right-1 h-1.5 w-1.5 animate-ping rounded-full bg-[var(--status-danger)]" />
        </>
      ) : (
        <EqIcon name="mic" size={14} className="h-3.5 w-3.5" />
      )}
    </button>
  );
};

/** 输入框右侧语音播报快捷开关（播报中一键停止，空闲时一键切换自动朗读） */
export const ComposerTtsButton: React.FC<
  {
    locale?: Locale;
  } & Partial<{ isZh: boolean }>
> = ({ locale, isZh }) => {
  const t = useT(resolveVoiceUiLocale(locale, isZh));
  const rawTts = useDesktopStore((s) => s.settings.tts);
  const updateSettings = useDesktopStore((s) => s.updateSettings);
  const ttsSnap = useTtsPlayerSnapshot();
  const tts = useMemo(() => normalizeTtsSettings(rawTts), [rawTts]);

  if (!tts.enabled) return null;

  const isActive = ttsSnap.status !== "idle";
  const label = isActive
    ? t("ccs.tts.stopPlayback")
    : tts.autoRead
      ? t("ccs.tts.autoReadOn")
      : t("ccs.tts.autoReadOff");

  const handleClick = () => {
    if (isActive) {
      desktopTtsPlayer.stop(true);
      return;
    }
    const nextAutoRead = !tts.autoRead;
    if (!nextAutoRead) {
      desktopTtsPlayer.stop(true);
    }
    void updateSettings({ tts: { autoRead: nextAutoRead } });
  };

  return (
    <button
      type="button"
      data-testid="composer-tts-btn"
      onClick={handleClick}
      aria-pressed={isActive || tts.autoRead}
      aria-label={label}
      title={label}
      className={`relative flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-colors ${
        isActive
          ? "bg-[var(--accent-soft)] text-[var(--accent-primary)] ring-1 ring-[var(--accent-primary)]/45"
          : tts.autoRead
            ? "text-[var(--accent-primary)] hover:bg-[var(--accent-soft)]"
            : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      }`}
    >
      {isActive ? (
        <>
          <EqIcon name="stop" size={12} className="h-3 w-3" />
          <span className="absolute top-1 right-1 h-1.5 w-1.5 animate-ping rounded-full bg-[var(--accent-primary)]" />
        </>
      ) : tts.autoRead ? (
        <EqIcon name="volume" size={14} className="h-3.5 w-3.5" />
      ) : (
        <EqIcon name="volume-x" size={14} className="h-3.5 w-3.5" />
      )}
    </button>
  );
};

/** 语音听写错误提示横幅 */
export const ComposerVoiceErrorBanner: React.FC<{
  voiceError: string | null;
  locale?: Locale;
  onOpenSettings: () => void;
  onDismiss: () => void;
} & Partial<{ isZh: boolean }>> = ({ voiceError, locale, isZh, onOpenSettings, onDismiss }) => {
  const t = useT(resolveVoiceUiLocale(locale, isZh));
  if (!voiceError) return null;

  return (
    <div
      data-testid="composer-voice-error"
      className="mt-1.5 flex items-center justify-between gap-2 rounded-lg border border-[var(--status-warn)]/40 bg-[var(--status-warn-soft)] px-2.5 py-1 text-[11px] text-[var(--status-warn)]"
    >
      <span className="truncate">{voiceError}</span>
      <div className="flex shrink-0 items-center gap-2">
        <button type="button" onClick={onOpenSettings} className="font-medium underline">
          {t("ccs.voice.settingsBtn")}
        </button>
        <button type="button" onClick={onDismiss} aria-label={t("a11y.dismissError")} className="rounded p-0.5 hover:opacity-100">
          <EqIcon name="x" size={12} className="h-3 w-3" />
        </button>
      </div>
    </div>
  );
};
