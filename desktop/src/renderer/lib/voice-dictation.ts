import type { DesktopVoiceSettings, VoiceSttProvider } from "../../shared/protocol";

export const DEFAULT_VOICE_SETTINGS: DesktopVoiceSettings = {
  enabled: true,
  provider: "browser-speech",
  endpoint: "https://api.openai.com/v1/audio/transcriptions",
  model: "whisper-1",
  language: "zh-CN",
  localBinary: "whisper",
  apiKeyEnvVar: "OPENAI_API_KEY"
};

export type DictationStrategy = "browser-speech" | "desktop-rpc" | "disabled" | "unsupported";

export interface SpeechRecognitionAlternativeLike {
  transcript: string;
}

export interface SpeechRecognitionResultLike {
  isFinal: boolean;
  0?: SpeechRecognitionAlternativeLike;
}

export interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: ArrayLike<SpeechRecognitionResultLike>;
}

export interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: { error?: string; message?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort?(): void;
}

export type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

/**
 * 规范化前端语音设置（兼容 optimistic merge 期间 `settings.voice` 暂未填充的场景）。
 */
export function normalizeVoiceSettings(
  voice: Partial<DesktopVoiceSettings> | undefined
): DesktopVoiceSettings {
  const provider: VoiceSttProvider =
    voice?.provider === "local-whisper" || voice?.provider === "openai-compatible"
      ? voice.provider
      : "browser-speech";
  return {
    enabled: voice?.enabled !== false,
    provider,
    endpoint:
      typeof voice?.endpoint === "string"
        ? voice.endpoint
        : DEFAULT_VOICE_SETTINGS.endpoint,
    model:
      typeof voice?.model === "string" && voice.model.trim()
        ? voice.model.trim()
        : DEFAULT_VOICE_SETTINGS.model,
    language:
      typeof voice?.language === "string" && voice.language.trim()
        ? voice.language.trim()
        : DEFAULT_VOICE_SETTINGS.language,
    localBinary:
      typeof voice?.localBinary === "string"
        ? voice.localBinary.trim()
        : DEFAULT_VOICE_SETTINGS.localBinary,
    apiKeyEnvVar:
      typeof voice?.apiKeyEnvVar === "string"
        ? voice.apiKeyEnvVar.trim()
        : DEFAULT_VOICE_SETTINGS.apiKeyEnvVar
  };
}

export function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

export function isWebSpeechSupported(): boolean {
  return getSpeechRecognitionCtor() !== null;
}

export function isMediaRecorderSupported(): boolean {
  return (
    typeof navigator !== "undefined" &&
    typeof navigator.mediaDevices?.getUserMedia === "function" &&
    typeof MediaRecorder !== "undefined"
  );
}

/**
 * 根据配置与当前浏览器能力解析听写策略：
 * - `browser-speech` 优先使用 Web Speech API；若当前环境缺失且无本地/云端回退配置则给出明确引导；
 * - `local-whisper` / `openai-compatible` 使用 MediaRecorder 采集音频并交由桌面端安全 STT RPC 转写。
 */
export function resolveDictationStrategy(
  voice: DesktopVoiceSettings,
  capabilities: { webSpeech?: boolean; mediaRecorder?: boolean } = {}
): DictationStrategy {
  if (!voice.enabled) return "disabled";
  const hasWebSpeech = capabilities.webSpeech ?? isWebSpeechSupported();
  const hasRecorder = capabilities.mediaRecorder ?? isMediaRecorderSupported();

  if (voice.provider === "browser-speech") {
    if (hasWebSpeech) return "browser-speech";
    return "unsupported";
  }

  return hasRecorder ? "desktop-rpc" : "unsupported";
}

/**
 * 选择当前环境支持的最佳音频录制 MIME 类型。
 */
export function pickSupportedRecordingMimeType(): string {
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/ogg;codecs=opus",
    "audio/ogg",
    "audio/mp4"
  ];
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
    return "audio/webm";
  }
  for (const mime of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(mime)) {
        return mime;
      }
    } catch {
      // ignore
    }
  }
  return "audio/webm";
}

/**
 * 将录音二进制 ArrayBuffer 编码为 Base64 字符串（分块防调用栈溢出）。
 */
export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  if (typeof btoa === "function") {
    return btoa(binary);
  }
  return Buffer.from(bytes).toString("base64");
}

/**
 * 将语音转写结果安全追加到现有输入框草稿（自动处理中英文衔接空格）。
 */
export function appendDictationTranscript(existingDraft: string, transcript: string): string {
  const cleanTranscript = String(transcript ?? "").trim();
  if (!cleanTranscript) return existingDraft;
  const current = String(existingDraft ?? "");
  if (!current.trim()) {
    return cleanTranscript;
  }
  if (/[\s\n]$/.test(current)) {
    return `${current}${cleanTranscript}`;
  }
  const lastChar = current.slice(-1);
  const firstChar = cleanTranscript[0] ?? "";
  const isBothAsciiWord = /[A-Za-z0-9.,!?;:)]/.test(lastChar) && /[A-Za-z0-9]/.test(firstChar);
  return isBothAsciiWord ? `${current} ${cleanTranscript}` : `${current} ${cleanTranscript}`;
}
