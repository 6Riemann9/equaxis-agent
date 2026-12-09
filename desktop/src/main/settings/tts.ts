import type { DesktopTtsSettings } from "../../shared/protocol.js";
import { validateVoiceEndpointUrl } from "../voice-stt-service.js";

export const DEFAULT_TTS_ENDPOINT = "http://127.0.0.1:8881";
export const DEFAULT_TTS_VOICE = "小e";

/** 生成桌面端本地流式语音播报（TTS）默认配置，开箱即连本地 Fish Audio S2-Pro 服务。 */
export function createDefaultTtsSettings(): DesktopTtsSettings {
  return {
    enabled: true,
    autoRead: true,
    endpoint: DEFAULT_TTS_ENDPOINT,
    voice: DEFAULT_TTS_VOICE,
    useIcl: true,
    temperature: 0.8
  };
}

/** 校验 TTS 服务端点 URL：仅允许 HTTPS 或指向本机 loopback 的 HTTP，并去除尾部斜杠。 */
export function validateTtsEndpointUrl(rawUrl: unknown): string {
  return validateVoiceEndpointUrl(rawUrl).replace(/\/+$/, "");
}

/** 校验并清洗 TTS 设置分段，严格模式下对非法参数抛错。 */
export function sanitizeTtsSettings(
  rawTts: unknown,
  baseTts: DesktopTtsSettings | undefined,
  strict: boolean
): DesktopTtsSettings {
  const out: DesktopTtsSettings = baseTts ? { ...baseTts } : createDefaultTtsSettings();
  if (!rawTts || typeof rawTts !== "object" || Array.isArray(rawTts)) {
    return out;
  }

  const rec = rawTts as Record<string, unknown>;
  if (typeof rec.enabled === "boolean") out.enabled = rec.enabled;
  if (typeof rec.autoRead === "boolean") out.autoRead = rec.autoRead;
  if (typeof rec.useIcl === "boolean") out.useIcl = rec.useIcl;

  if ("endpoint" in rec) {
    if (typeof rec.endpoint === "string" && !rec.endpoint.trim()) {
      if (strict && out.enabled) {
        throw new Error("TTS endpoint cannot be empty when TTS is enabled");
      }
      out.endpoint = "";
    } else {
      try {
        out.endpoint = validateTtsEndpointUrl(rec.endpoint);
      } catch (err) {
        if (strict) throw err;
      }
    }
  }

  if (typeof rec.voice === "string") {
    const cleaned = rec.voice.replace(/[\0\r\n]/g, "").trim().slice(0, 64);
    if (cleaned) {
      out.voice = cleaned;
    } else if (strict && rec.voice.trim() === "") {
      throw new Error("tts.voice cannot be empty");
    }
  } else if ("voice" in rec && strict) {
    throw new Error("tts.voice must be a string");
  }

  if ("temperature" in rec) {
    const num = Number(rec.temperature);
    if (Number.isFinite(num)) {
      const clamped = Math.max(0.2, Math.min(1.5, num));
      out.temperature = Math.round(clamped * 100) / 100;
    } else if (strict) {
      throw new Error(`Invalid tts.temperature: "${String(rec.temperature)}"`);
    }
  }

  return out;
}
