import type { DesktopVoiceSettings, VoiceSttProvider } from "../../shared/protocol.js";
import {
  DEFAULT_VOICE_OPENAI_ENDPOINT,
  validateLocalWhisperBinary,
  validateVoiceApiKeyEnvVar,
  validateVoiceEndpointUrl
} from "../voice-stt-service.js";
import { isEnumValue } from "./shared.js";

const VALID_VOICE_PROVIDERS = new Set<VoiceSttProvider>([
  "browser-speech",
  "local-whisper",
  "openai-compatible"
]);

/** 生成桌面端语音听写（STT）默认配置。 */
export function createDefaultVoiceSettings(): DesktopVoiceSettings {
  return {
    enabled: true,
    provider: "browser-speech",
    endpoint: DEFAULT_VOICE_OPENAI_ENDPOINT,
    model: "whisper-1",
    language: "zh-CN",
    localBinary: "whisper",
    apiKeyEnvVar: "OPENAI_API_KEY"
  };
}

/** 校验并清洗语音听写设置分段，严格模式下对非法参数抛错。 */
export function sanitizeVoiceSettings(
  rawVoice: unknown,
  baseVoice: DesktopVoiceSettings | undefined,
  strict: boolean
): DesktopVoiceSettings {
  const out: DesktopVoiceSettings = baseVoice ? { ...baseVoice } : createDefaultVoiceSettings();
  if (!rawVoice || typeof rawVoice !== "object" || Array.isArray(rawVoice)) {
    return out;
  }

  const v = rawVoice as Record<string, unknown>;
  if (typeof v.enabled === "boolean") out.enabled = v.enabled;

  if ("provider" in v) {
    if (isEnumValue(VALID_VOICE_PROVIDERS, v.provider)) {
      out.provider = v.provider;
    } else if (strict) {
      throw new Error(`Invalid voice.provider: "${String(v.provider)}"`);
    }
  }

  if ("endpoint" in v) {
    if (typeof v.endpoint === "string" && !v.endpoint.trim()) {
      out.endpoint = "";
    } else {
      try {
        out.endpoint = validateVoiceEndpointUrl(v.endpoint);
      } catch (err) {
        if (strict) throw err;
      }
    }
  }

  if (typeof v.model === "string" && !/[\0\r\n]/.test(v.model)) {
    out.model = v.model.trim().slice(0, 128);
  }

  if (typeof v.language === "string" && !/[\0\r\n]/.test(v.language)) {
    const cleanLang = v.language.trim().slice(0, 32);
    if (!cleanLang || /^[A-Za-z0-9_-]+$/.test(cleanLang)) {
      out.language = cleanLang;
    } else if (strict) {
      throw new Error(`Invalid voice.language: "${cleanLang}"`);
    }
  }

  if ("localBinary" in v) {
    if (typeof v.localBinary === "string" && !v.localBinary.trim()) {
      if (strict && out.provider === "local-whisper") {
        throw new Error("voice.localBinary cannot be empty when provider is local-whisper");
      }
      out.localBinary = "";
    } else {
      try {
        out.localBinary = validateLocalWhisperBinary(v.localBinary);
      } catch (err) {
        if (strict) throw err;
      }
    }
  }

  if ("apiKeyEnvVar" in v) {
    try {
      out.apiKeyEnvVar = validateVoiceApiKeyEnvVar(v.apiKeyEnvVar);
    } catch (err) {
      if (strict) throw err;
    }
  }

  return out;
}
