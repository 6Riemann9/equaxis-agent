import React, { useEffect, useMemo, useRef, useState } from "react";
import { Loader2, Mic, MicOff, X } from "lucide-react";
import { formatShortcutForDisplay } from "@shared/shortcuts";
import { getDesktopClient } from "../../lib/client";
import {
  appendDictationTranscript,
  arrayBufferToBase64,
  getSpeechRecognitionCtor,
  normalizeVoiceSettings,
  pickSupportedRecordingMimeType,
  resolveBrowserSpeechLang,
  resolveDictationStrategy,
  type SpeechRecognitionLike
} from "../../lib/voice-dictation";
import { useDesktopStore } from "../../store/useDesktopStore";

export type VoiceDictationState = "idle" | "listening" | "transcribing";

export interface UseVoiceDictationOptions {
  containerRef: React.RefObject<HTMLDivElement | null>;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  isZh: boolean;
}

/** 管理语音听写（Web Speech API 与 MediaRecorder 回退）状态与全局快捷键监听 */
export function useVoiceDictation({
  containerRef,
  textareaRef,
  isZh
}: UseVoiceDictationOptions) {
  const settings = useDesktopStore((s) => s.settings);
  const setComposerDraft = useDesktopStore((s) => s.setComposerDraft);
  const openSettingsAt = useDesktopStore((s) => s.openSettingsAt);

  const [voiceState, setVoiceState] = useState<VoiceDictationState>("idle");
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const voiceSettings = useMemo(() => normalizeVoiceSettings(settings.voice), [settings.voice]);

  const stopMediaResources = () => {
    if (mediaStreamRef.current) {
      for (const track of mediaStreamRef.current.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
      mediaStreamRef.current = null;
    }
    mediaRecorderRef.current = null;
  };

  const stopVoiceDictation = () => {
    if (recognitionRef.current) {
      try {
        recognitionRef.current.stop();
      } catch {
        // ignore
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
    return () => {
      try {
        recognitionRef.current?.abort?.();
      } catch {
        // ignore
      }
      recognitionRef.current = null;
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
        try {
          mediaRecorderRef.current.stop();
        } catch {
          // ignore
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
      setVoiceError(isZh ? "语音听写已在设置中禁用" : "Voice dictation is disabled in Settings");
      return;
    }
    if (strategy === "unsupported") {
      setVoiceError(
        voiceSettings.provider === "browser-speech"
          ? isZh
            ? "当前桌面环境不支持浏览器原生语音识别，请在设置中选择本地 Whisper 或云端 STT"
            : "Web Speech is unavailable here; configure Local Whisper or OpenAI-compatible STT in Settings"
          : isZh
            ? "当前运行环境不支持麦克风录音"
            : "Microphone recording is unavailable in this environment"
      );
      return;
    }

    if (strategy === "browser-speech") {
      const Ctor = getSpeechRecognitionCtor();
      if (!Ctor) {
        setVoiceError(isZh ? "浏览器语音识别不可用" : "Web Speech API unavailable");
        return;
      }
      const recognition = new Ctor();
      recognition.lang = resolveBrowserSpeechLang(voiceSettings.language);
      recognition.continuous = true;
      recognition.interimResults = false;
      recognition.onresult = (event) => {
        const parts: string[] = [];
        for (let i = event.resultIndex; i < event.results.length; i += 1) {
          const item = event.results[i];
          if (item?.isFinal && item[0]?.transcript) {
            parts.push(item[0].transcript);
          }
        }
        const chunk = parts.join(" ").trim();
        if (chunk) {
          const curDraft = useDesktopStore.getState().composerDraft;
          setComposerDraft(appendDictationTranscript(curDraft, chunk));
        }
      };
      recognition.onerror = (ev) => {
        setVoiceError(
          ev?.error
            ? isZh
              ? `语音识别错误: ${ev.error}`
              : `Speech recognition error: ${ev.error}`
            : isZh
              ? "语音识别中断"
              : "Speech recognition interrupted"
        );
        recognitionRef.current = null;
        setVoiceState("idle");
      };
      recognition.onend = () => {
        recognitionRef.current = null;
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
      const mimeType = pickSupportedRecordingMimeType();
      const recorder = new MediaRecorder(stream, { mimeType });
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
        setVoiceState("idle");
        setVoiceError(isZh ? "音频录制发生错误" : "Audio recording error");
      };
      recorder.onstop = () => {
        const chunks = audioChunksRef.current.slice();
        audioChunksRef.current = [];
        const finalMime = recorder.mimeType || mimeType;
        stopMediaResources();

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
            if (res.ok && res.text.trim()) {
              const curDraft = useDesktopStore.getState().composerDraft;
              setComposerDraft(appendDictationTranscript(curDraft, res.text));
              window.requestAnimationFrame(() => textareaRef.current?.focus());
            } else if (!res.text.trim()) {
              setVoiceError(isZh ? "未识别到有效语音内容" : "No speech detected in recording");
            }
          })
          .catch((err) => {
            setVoiceError(err instanceof Error ? err.message : String(err));
          })
          .finally(() => {
            setVoiceState("idle");
          });
      };

      setVoiceState("listening");
      recorder.start();
    } catch (err) {
      stopMediaResources();
      setVoiceState("idle");
      setVoiceError(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    const onShortcutToggle = () => {
      if (!containerRef.current || containerRef.current.offsetParent === null) return;
      void handleToggleVoiceDictation();
    };
    window.addEventListener("equaxis:toggle-voice-dictation", onShortcutToggle);
    return () => window.removeEventListener("equaxis:toggle-voice-dictation", onShortcutToggle);
  });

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
      openSettingsAt("system");
    },
    toggleVoiceDictation: handleToggleVoiceDictation
  };
}

/** 输入框右侧语音听写按钮 */
export const ComposerVoiceButton: React.FC<{
  voiceState: VoiceDictationState;
  shortcutDisplay: string;
  isZh: boolean;
  onToggle: () => void;
}> = ({ voiceState, shortcutDisplay, isZh, onToggle }) => (
  <button
    type="button"
    data-testid="composer-voice-btn"
    onClick={onToggle}
    disabled={voiceState === "transcribing"}
    aria-pressed={voiceState === "listening"}
    aria-label={
      voiceState === "listening"
        ? isZh
          ? "点击停止语音听写"
          : "Stop voice dictation"
        : voiceState === "transcribing"
          ? isZh
            ? "正在转写语音..."
            : "Transcribing speech..."
          : isZh
            ? "语音听写"
            : "Voice dictation"
    }
    title={
      voiceState === "listening"
        ? isZh
          ? "点击停止语音听写"
          : "Stop voice dictation"
        : voiceState === "transcribing"
          ? isZh
            ? "正在转写语音..."
            : "Transcribing speech..."
          : `${isZh ? "语音听写" : "Voice dictation"} (${shortcutDisplay})`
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
        <MicOff className="h-3.5 w-3.5" />
        <span className="absolute top-1 right-1 h-1.5 w-1.5 animate-ping rounded-full bg-[var(--status-danger)]" />
      </>
    ) : (
      <Mic className="h-3.5 w-3.5" />
    )}
  </button>
);

/** 语音听写错误提示横幅 */
export const ComposerVoiceErrorBanner: React.FC<{
  voiceError: string | null;
  isZh: boolean;
  onOpenSettings: () => void;
  onDismiss: () => void;
}> = ({ voiceError, isZh, onOpenSettings, onDismiss }) => {
  if (!voiceError) return null;

  return (
    <div
      data-testid="composer-voice-error"
      className="mt-1.5 flex items-center justify-between gap-2 rounded-lg border border-[var(--status-warn)]/40 bg-[var(--status-warn-soft)] px-2.5 py-1 text-[11px] text-[var(--status-warn)]"
    >
      <span className="truncate">{voiceError}</span>
      <div className="flex shrink-0 items-center gap-2">
        <button type="button" onClick={onOpenSettings} className="font-medium underline">
          {isZh ? "语音设置" : "Voice Settings"}
        </button>
        <button type="button" onClick={onDismiss} aria-label={isZh ? "关闭错误提示" : "Dismiss error"} className="rounded p-0.5 hover:opacity-100">
          <X className="h-3 w-3" />
        </button>
      </div>
    </div>
  );
};
