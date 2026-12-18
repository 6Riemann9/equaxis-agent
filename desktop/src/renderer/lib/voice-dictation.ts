import type { DesktopVoiceSettings, VoiceSttProvider } from "../../shared/protocol";
import { createTranslator, selectByLocale, type Locale } from "./i18n";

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
export function pickSupportedRecordingMimeType(): string | undefined {
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/ogg;codecs=opus",
    "audio/ogg",
    "audio/mp4"
  ];
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
    return undefined;
  }
  for (const mime of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(mime)) {
        return mime;
      }
    } catch {
      // catch-ok: MediaRecorder MIME 类型探测受浏览器实现差异抛错时跳过该格式
    }
  }
  return undefined;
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
  return isBothAsciiWord ? `${current} ${cleanTranscript}` : `${current}${cleanTranscript}`;
}

/**
 * 清洗桌面端语音 RPC 返回的异常文本，剥离 Electron IPC 远程调用前缀并保持简洁可读。
 */
export function formatVoiceErrorMessage(raw: unknown): string {
  let msg = raw instanceof Error ? raw.message : String(raw ?? "");
  msg = msg.trim();
  // 循环剥离多层 IPC/Error/自定义子类异常名包装前缀
  for (let i = 0; i < 4; i += 1) {
    const strippedIpc = msg.replace(/^Error invoking remote method '[^']+':\s*/i, "");
    const strippedErr = strippedIpc.replace(/^(?:[A-Z][A-Za-z0-9_]*Error|Error):\s*/, "").trim();
    if (strippedErr === msg) break;
    msg = strippedErr;
  }
  return msg;
}

/** 表示在 STT 下拉选项中选择“手动自定义输入”的哨兵值。 */
export const VOICE_CUSTOM_OPTION = "__custom__";

/** 语音听写预设下拉选项定义。 */
export interface VoicePresetOption {
  value: string;
  labelZh: string;
  labelEn: string;
  descriptionZh?: string;
  descriptionEn?: string;
}

/** 云端 OpenAI 兼容 STT 服务商预设定义。 */
export interface CloudSttProviderPreset {
  id: string;
  labelZh: string;
  labelEn: string;
  descriptionZh: string;
  descriptionEn: string;
  endpoint: string;
  defaultModel: string;
  defaultEnvVar: string;
  models: readonly VoicePresetOption[];
}

/** 常用语音识别语言预设（`auto` 仅用于支持自动检测的 Whisper / 云端引擎）。 */
export const VOICE_LANGUAGE_PRESETS: readonly VoicePresetOption[] = [
  {
    value: "auto",
    labelZh: "自动检测语言 (auto)",
    labelEn: "Auto-detect (auto)",
    descriptionZh: "由 Whisper / 云端模型自动识别语种",
    descriptionEn: "Let Whisper or cloud STT detect spoken language"
  },
  {
    value: "zh-CN",
    labelZh: "中文（简体） · zh-CN",
    labelEn: "Chinese (Simplified) · zh-CN",
    descriptionZh: "普通话（中国大陆）",
    descriptionEn: "Mandarin Chinese (Mainland)"
  },
  {
    value: "zh-TW",
    labelZh: "中文（繁體） · zh-TW",
    labelEn: "Chinese (Traditional) · zh-TW",
    descriptionZh: "繁體中文（台灣）",
    descriptionEn: "Traditional Chinese (Taiwan)"
  },
  {
    value: "zh-HK",
    labelZh: "粤语（香港） · zh-HK",
    labelEn: "Cantonese (Hong Kong) · zh-HK",
    descriptionZh: "廣東話 / 繁體中文",
    descriptionEn: "Cantonese (Hong Kong)"
  },
  {
    value: "en-US",
    labelZh: "英语（美国） · en-US",
    labelEn: "English (US) · en-US",
    descriptionZh: "美式英语常用默认",
    descriptionEn: "American English"
  },
  {
    value: "en-GB",
    labelZh: "英语（英国） · en-GB",
    labelEn: "English (UK) · en-GB",
    descriptionZh: "英式英语",
    descriptionEn: "British English"
  },
  {
    value: "ja-JP",
    labelZh: "日语 · ja-JP",
    labelEn: "Japanese · ja-JP",
    descriptionZh: "日本語",
    descriptionEn: "Japanese"
  },
  {
    value: "ko-KR",
    labelZh: "韩语 · ko-KR",
    labelEn: "Korean · ko-KR",
    descriptionZh: "한국어",
    descriptionEn: "Korean"
  },
  {
    value: "fr-FR",
    labelZh: "法语 · fr-FR",
    labelEn: "French · fr-FR",
    descriptionZh: "Français",
    descriptionEn: "French"
  },
  {
    value: "de-DE",
    labelZh: "德语 · de-DE",
    labelEn: "German · de-DE",
    descriptionZh: "Deutsch",
    descriptionEn: "German"
  },
  {
    value: "es-ES",
    labelZh: "西班牙语 · es-ES",
    labelEn: "Spanish · es-ES",
    descriptionZh: "Español",
    descriptionEn: "Spanish"
  },
  {
    value: "ru-RU",
    labelZh: "俄语 · ru-RU",
    labelEn: "Russian · ru-RU",
    descriptionZh: "Русский",
    descriptionEn: "Russian"
  },
  {
    value: "pt-BR",
    labelZh: "葡萄牙语（巴西） · pt-BR",
    labelEn: "Portuguese (Brazil) · pt-BR",
    descriptionZh: "Português (Brasil)",
    descriptionEn: "Portuguese (Brazil)"
  }
];

/** 本地 Whisper 常用模型规格预设。 */
export const LOCAL_WHISPER_MODEL_PRESETS: readonly VoicePresetOption[] = [
  {
    value: "tiny",
    labelZh: "tiny（极速轻量）",
    labelEn: "tiny (Fastest)",
    descriptionZh: "体积约 75 MB，适合低配即时预览",
    descriptionEn: "~75 MB, lowest latency and smallest footprint"
  },
  {
    value: "base",
    labelZh: "base（均衡推荐）",
    labelEn: "base (Balanced)",
    descriptionZh: "体积约 145 MB，速度与准确率均衡",
    descriptionEn: "~145 MB, balanced speed and accuracy"
  },
  {
    value: "small",
    labelZh: "small（中文推荐）",
    labelEn: "small (High Accuracy)",
    descriptionZh: "体积约 480 MB，中文短句识别显著更稳",
    descriptionEn: "~480 MB, noticeably better CJK recognition"
  },
  {
    value: "medium",
    labelZh: "medium（专业精度）",
    labelEn: "medium (Professional)",
    descriptionZh: "体积约 1.5 GB，适合专业术语混合场景",
    descriptionEn: "~1.5 GB, strong technical vocabulary handling"
  },
  {
    value: "large-v3-turbo",
    labelZh: "large-v3-turbo（旗舰高速）",
    labelEn: "large-v3-turbo (Flagship Fast)",
    descriptionZh: "体积约 1.6 GB，兼顾旗舰精度与高吞吐",
    descriptionEn: "~1.6 GB, near-flagship accuracy at high speed"
  },
  {
    value: "large-v3",
    labelZh: "large-v3（旗舰最高精度）",
    labelEn: "large-v3 (Max Accuracy)",
    descriptionZh: "体积约 3.1 GB，多语种最高识别质量",
    descriptionEn: "~3.1 GB, highest multilingual accuracy"
  }
];

/** 本地 Whisper 引擎/命令预设。 */
export const LOCAL_WHISPER_BINARY_PRESETS: readonly VoicePresetOption[] = [
  {
    value: "whisper",
    labelZh: "whisper（自动探测：CLI 或本机 faster-whisper）",
    labelEn: "whisper (Auto: CLI or Python faster-whisper)",
    descriptionZh: "优先调用 whisper CLI；未安装时自动使用本机 Python faster-whisper 引擎",
    descriptionEn: "Tries whisper CLI first, then falls back cleanly to Python faster-whisper"
  },
  {
    value: "faster-whisper",
    labelZh: "faster-whisper（直连 Python 加速引擎）",
    labelEn: "faster-whisper (Python CTranslate2)",
    descriptionZh: "直接调用本机 Python faster-whisper，无需独立 CLI 或系统 ffmpeg",
    descriptionEn: "Runs Python faster-whisper directly without a standalone CLI or ffmpeg"
  },
  {
    value: "whisper-cli",
    labelZh: "whisper-cli（whisper.cpp 原生 CLI）",
    labelEn: "whisper-cli (whisper.cpp CLI)",
    descriptionZh: "C++ 原生轻量发行版命令行（需配合 ggml 模型路径；缺失时可回退）",
    descriptionEn: "Native whisper.cpp CLI binary (falls back to Python if unavailable)"
  }
];

/** 云端 OpenAI 兼容 STT 服务商及配套模型预设。 */
export const CLOUD_STT_PROVIDER_PRESETS: readonly CloudSttProviderPreset[] = [
  {
    id: "openai",
    labelZh: "OpenAI 官方",
    labelEn: "OpenAI Official",
    descriptionZh: "api.openai.com/v1/audio/transcriptions",
    descriptionEn: "api.openai.com/v1/audio/transcriptions",
    endpoint: "https://api.openai.com/v1/audio/transcriptions",
    defaultModel: "gpt-4o-mini-transcribe",
    defaultEnvVar: "OPENAI_API_KEY",
    models: [
      {
        value: "gpt-4o-mini-transcribe",
        labelZh: "gpt-4o-mini-transcribe（推荐 · 高性价比）",
        labelEn: "gpt-4o-mini-transcribe (Recommended)",
        descriptionZh: "新一代低延迟高准确率转写模型",
        descriptionEn: "Fast, cost-effective next-gen transcription model"
      },
      {
        value: "gpt-4o-transcribe",
        labelZh: "gpt-4o-transcribe（旗舰高精度）",
        labelEn: "gpt-4o-transcribe (Flagship)",
        descriptionZh: "复杂口音与专业术语识别更准确",
        descriptionEn: "Highest transcription fidelity for complex speech"
      },
      {
        value: "whisper-1",
        labelZh: "whisper-1（经典通用）",
        labelEn: "whisper-1 (Classic)",
        descriptionZh: "OpenAI 传统 Whisper v2 接口模型",
        descriptionEn: "Classic OpenAI Whisper v2 model"
      }
    ]
  },
  {
    id: "groq",
    labelZh: "Groq Whisper（极速）",
    labelEn: "Groq Whisper (Ultra-fast)",
    descriptionZh: "api.groq.com/openai/v1/audio/transcriptions",
    descriptionEn: "api.groq.com/openai/v1/audio/transcriptions",
    endpoint: "https://api.groq.com/openai/v1/audio/transcriptions",
    defaultModel: "whisper-large-v3-turbo",
    defaultEnvVar: "GROQ_API_KEY",
    models: [
      {
        value: "whisper-large-v3-turbo",
        labelZh: "whisper-large-v3-turbo（极速多语言）",
        labelEn: "whisper-large-v3-turbo (Fast)",
        descriptionZh: "毫秒级返回，中文表现均衡",
        descriptionEn: "Sub-second inference with strong multilingual quality"
      },
      {
        value: "whisper-large-v3",
        labelZh: "whisper-large-v3（高精度）",
        labelEn: "whisper-large-v3 (High Accuracy)",
        descriptionZh: "Groq 托管的完整 Whisper v3 模型",
        descriptionEn: "Full Whisper v3 hosted on Groq"
      }
    ]
  },
  {
    id: "siliconflow",
    labelZh: "硅基流动 SiliconFlow",
    labelEn: "SiliconFlow",
    descriptionZh: "api.siliconflow.cn/v1/audio/transcriptions",
    descriptionEn: "api.siliconflow.cn/v1/audio/transcriptions",
    endpoint: "https://api.siliconflow.cn/v1/audio/transcriptions",
    defaultModel: "FunAudioLLM/SenseVoiceSmall",
    defaultEnvVar: "SILICONFLOW_API_KEY",
    models: [
      {
        value: "FunAudioLLM/SenseVoiceSmall",
        labelZh: "FunAudioLLM/SenseVoiceSmall（中文极速）",
        labelEn: "FunAudioLLM/SenseVoiceSmall",
        descriptionZh: "中英混合识别极快，适合日常听写",
        descriptionEn: "Fast bilingual CJK/English dictation"
      },
      {
        value: "TeleAI/TeleSpeechASR",
        labelZh: "TeleAI/TeleSpeechASR（中文语音识别）",
        labelEn: "TeleAI/TeleSpeechASR",
        descriptionZh: "中文普通话与方言增强模型",
        descriptionEn: "Chinese speech recognition specialist"
      }
    ]
  },
  {
    id: "local-server",
    labelZh: "本机兼容服务（Loopback 免密）",
    labelEn: "Local Server (Loopback, No Key)",
    descriptionZh: "127.0.0.1:8000/v1/audio/transcriptions（WhisperLive / Speaches 等）",
    descriptionEn: "127.0.0.1:8000/v1/audio/transcriptions",
    endpoint: "http://127.0.0.1:8000/v1/audio/transcriptions",
    defaultModel: "whisper-1",
    defaultEnvVar: "",
    models: [
      {
        value: "whisper-1",
        labelZh: "whisper-1（默认兼容别名）",
        labelEn: "whisper-1 (Default Alias)",
        descriptionZh: "多数本地 OpenAI STT 代理通用别名",
        descriptionEn: "Generic alias used by local STT proxies"
      },
      {
        value: "Systran/faster-whisper-small",
        labelZh: "Systran/faster-whisper-small",
        labelEn: "Systran/faster-whisper-small",
        descriptionZh: "Speaches / faster-whisper-server 常用中文模型",
        descriptionEn: "Popular Speaches / faster-whisper-server model"
      },
      {
        value: "Systran/faster-whisper-large-v3",
        labelZh: "Systran/faster-whisper-large-v3",
        labelEn: "Systran/faster-whisper-large-v3",
        descriptionZh: "Speaches / faster-whisper-server 高精度模型",
        descriptionEn: "High accuracy Speaches model"
      }
    ]
  }
];

/** 常用 STT API Key 环境变量名预设（严禁保存明文密钥）。 */
export const VOICE_API_KEY_ENV_PRESETS: readonly VoicePresetOption[] = [
  {
    value: "OPENAI_API_KEY",
    labelZh: "OPENAI_API_KEY",
    labelEn: "OPENAI_API_KEY",
    descriptionZh: "OpenAI 及大多数默认兼容服务",
    descriptionEn: "OpenAI and compatible endpoints"
  },
  {
    value: "GROQ_API_KEY",
    labelZh: "GROQ_API_KEY",
    labelEn: "GROQ_API_KEY",
    descriptionZh: "Groq Cloud 语音转写环境变量",
    descriptionEn: "Groq Cloud API key env var"
  },
  {
    value: "SILICONFLOW_API_KEY",
    labelZh: "SILICONFLOW_API_KEY",
    labelEn: "SILICONFLOW_API_KEY",
    descriptionZh: "硅基流动 SiliconFlow API 密钥变量",
    descriptionEn: "SiliconFlow API key env var"
  },
  {
    value: "EQUAXIS_STT_API_KEY",
    labelZh: "EQUAXIS_STT_API_KEY",
    labelEn: "EQUAXIS_STT_API_KEY",
    descriptionZh: "专用语音转写服务密钥环境变量",
    descriptionEn: "Dedicated STT service API key env var"
  },
  {
    value: "",
    labelZh: "留空（仅限本机 loopback 免密）",
    labelEn: "None (Local loopback without key)",
    descriptionZh: "连接本机 127.0.0.1 / localhost 时无需鉴权变量",
    descriptionEn: "For keyless 127.0.0.1 / localhost STT servers"
  }
];

function resolveVoiceLocale(localeOrIsZh: boolean | Locale): Locale {
  if (localeOrIsZh === "en" || localeOrIsZh === false) return "en";
  return "zh";
}

function mapPresetList(
  items: readonly VoicePresetOption[],
  locale: Locale
): Array<{ value: string; label: string; description?: string }> {
  return items.map((item) => ({
    value: item.value,
    label: selectByLocale(locale, item.labelZh, item.labelEn),
    description: selectByLocale(locale, item.descriptionZh, item.descriptionEn)
  }));
}

function normalizeEndpointForMatch(rawEndpoint: string | undefined): string {
  return String(rawEndpoint ?? "")
    .trim()
    .replace(/\/+$/, "")
    .toLowerCase();
}

/**
 * 为浏览器原生 `SpeechRecognition.lang` 解析安全有效的语言标签（避免误传 `auto` 或空字符串）。
 */
export function resolveBrowserSpeechLang(language: string | undefined): string {
  const clean = typeof language === "string" ? language.trim() : "";
  if (!clean || clean.toLowerCase() === "auto") {
    return DEFAULT_VOICE_SETTINGS.language;
  }
  return clean;
}

/**
 * 根据端点 URL 识别匹配的云端 STT 预设 ID，未匹配时返回自定义标识 `VOICE_CUSTOM_OPTION`。
 */
export function detectCloudSttPresetId(endpoint: string | undefined): string {
  const normalized = normalizeEndpointForMatch(endpoint);
  if (!normalized) return VOICE_CUSTOM_OPTION;
  const matched = CLOUD_STT_PROVIDER_PRESETS.find(
    (preset) => normalizeEndpointForMatch(preset.endpoint) === normalized
  );
  return matched ? matched.id : VOICE_CUSTOM_OPTION;
}

/**
 * 生成指定 STT 引擎下的识别语言下拉选项（浏览器语音不提供 `auto`）。
 */
export function getVoiceLanguageOptions(
  provider: VoiceSttProvider,
  localeOrIsZh: boolean | Locale
): Array<{ value: string; label: string; description?: string }> {
  const locale = resolveVoiceLocale(localeOrIsZh);
  const t = createTranslator(locale);
  const filtered =
    provider === "browser-speech"
      ? VOICE_LANGUAGE_PRESETS.filter((item) => item.value !== "auto")
      : VOICE_LANGUAGE_PRESETS;
  return [
    ...mapPresetList(filtered, locale),
    {
      value: VOICE_CUSTOM_OPTION,
      label: t("ccs.voice.customLangLabel"),
      description: t("ccs.voice.customLangDesc")
    }
  ];
}

/**
 * 生成指定引擎与云端服务商下的 STT 模型下拉选项（`browser-speech` 返回空数组）。
 */
export function getVoiceModelOptions(
  provider: VoiceSttProvider,
  cloudPresetId: string,
  localeOrIsZh: boolean | Locale
): Array<{ value: string; label: string; description?: string }> {
  if (provider === "browser-speech") {
    return [];
  }
  const locale = resolveVoiceLocale(localeOrIsZh);
  const t = createTranslator(locale);

  let baseItems: VoicePresetOption[];
  if (provider === "local-whisper") {
    baseItems = [...LOCAL_WHISPER_MODEL_PRESETS];
  } else {
    const matchedPreset = CLOUD_STT_PROVIDER_PRESETS.find((preset) => preset.id === cloudPresetId);
    if (matchedPreset) {
      baseItems = [...matchedPreset.models];
    } else {
      const seen = new Set<string>();
      baseItems = [];
      for (const preset of CLOUD_STT_PROVIDER_PRESETS) {
        for (const model of preset.models) {
          if (seen.has(model.value)) continue;
          seen.add(model.value);
          baseItems.push(model);
        }
      }
    }
  }

  return [
    ...mapPresetList(baseItems, locale),
    {
      value: VOICE_CUSTOM_OPTION,
      label: t("ccs.voice.customModelLabel"),
      description: t("ccs.voice.customModelDesc")
    }
  ];
}

/**
 * 生成本地 Whisper CLI 可执行命令下拉选项。
 */
export function getLocalWhisperBinaryOptions(
  localeOrIsZh: boolean | Locale
): Array<{ value: string; label: string; description?: string }> {
  const locale = resolveVoiceLocale(localeOrIsZh);
  const t = createTranslator(locale);
  return [
    ...mapPresetList(LOCAL_WHISPER_BINARY_PRESETS, locale),
    {
      value: VOICE_CUSTOM_OPTION,
      label: t("ccs.voice.customBinaryLabel"),
      description: t("ccs.voice.customBinaryDesc")
    }
  ];
}

/**
 * 生成云端 OpenAI 兼容服务商预设下拉选项。
 */
export function getCloudSttPresetOptions(
  localeOrIsZh: boolean | Locale
): Array<{ value: string; label: string; description?: string }> {
  const locale = resolveVoiceLocale(localeOrIsZh);
  const t = createTranslator(locale);
  return [
    ...CLOUD_STT_PROVIDER_PRESETS.map((preset) => ({
      value: preset.id,
      label: selectByLocale(locale, preset.labelZh, preset.labelEn),
      description: selectByLocale(locale, preset.descriptionZh, preset.descriptionEn)
    })),
    {
      value: VOICE_CUSTOM_OPTION,
      label: t("ccs.voice.customEndpointLabel"),
      description: t("ccs.voice.customEndpointDesc")
    }
  ];
}

/**
 * 生成云端 STT API Key 环境变量名下拉选项。
 */
export function getVoiceApiKeyEnvOptions(
  localeOrIsZh: boolean | Locale
): Array<{ value: string; label: string; description?: string }> {
  const locale = resolveVoiceLocale(localeOrIsZh);
  const t = createTranslator(locale);
  return [
    ...mapPresetList(VOICE_API_KEY_ENV_PRESETS, locale),
    {
      value: VOICE_CUSTOM_OPTION,
      label: t("ccs.voice.customEnvLabel"),
      description: t("ccs.voice.customEnvDesc")
    }
  ];
}

/**
 * 判定当前值命中下拉预设还是回落为自定义输入状态。
 */
export function resolveSelectOrCustomValue(
  currentValue: string,
  presetValues: readonly string[]
): { selectValue: string; isCustom: boolean } {
  if (presetValues.includes(currentValue)) {
    return { selectValue: currentValue, isCustom: false };
  }
  return { selectValue: VOICE_CUSTOM_OPTION, isCustom: true };
}

const LOCAL_WHISPER_MODEL_SET = new Set(LOCAL_WHISPER_MODEL_PRESETS.map((item) => item.value));
const CLOUD_ONLY_MODEL_NAMES = new Set([
  "whisper-1",
  "gpt-4o-transcribe",
  "gpt-4o-mini-transcribe"
]);
const LOCAL_ONLY_SHORT_MODELS = new Set(["tiny", "base", "small", "medium"]);

/**
 * 切换 STT 识别引擎时自动修正不兼容的模型名，减少跨引擎切换后手工修改负担。
 */
export function resolveModelOnProviderSwitch(
  nextProvider: VoiceSttProvider,
  currentModel: string,
  endpoint: string
): string {
  const cleanModel = currentModel.trim();

  if (nextProvider === "local-whisper") {
    if (
      !cleanModel ||
      CLOUD_ONLY_MODEL_NAMES.has(cleanModel) ||
      cleanModel.includes("/") ||
      !LOCAL_WHISPER_MODEL_SET.has(cleanModel)
    ) {
      return "base";
    }
    return cleanModel;
  }

  if (nextProvider === "openai-compatible") {
    if (!cleanModel || LOCAL_ONLY_SHORT_MODELS.has(cleanModel)) {
      const presetId = detectCloudSttPresetId(endpoint);
      const matched = CLOUD_STT_PROVIDER_PRESETS.find((preset) => preset.id === presetId);
      return matched ? matched.defaultModel : "whisper-1";
    }
    return cleanModel;
  }

  return cleanModel || DEFAULT_VOICE_SETTINGS.model;
}
