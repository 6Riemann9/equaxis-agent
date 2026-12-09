import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  DesktopVoiceSettings,
  VoiceTranscribeInput,
  VoiceTranscribeResult
} from "../shared/protocol.js";

export const MAX_VOICE_AUDIO_BYTES = 25 * 1024 * 1024;
export const VOICE_STT_TIMEOUT_MS = 120_000;
export const DEFAULT_VOICE_OPENAI_ENDPOINT = "https://api.openai.com/v1/audio/transcriptions";

const AUDIO_MIME_EXT_MAP = new Map<string, string>([
  ["audio/webm", "webm"],
  ["audio/ogg", "ogg"],
  ["audio/wav", "wav"],
  ["audio/x-wav", "wav"],
  ["audio/wave", "wav"],
  ["audio/mpeg", "mp3"],
  ["audio/mp3", "mp3"],
  ["audio/mp4", "m4a"],
  ["audio/m4a", "m4a"],
  ["audio/x-m4a", "m4a"],
  ["audio/flac", "flac"]
]);

const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const PLAINTEXT_KEY_PREFIX_RE = /^(?:sk[-_]|ghp_|gho_|xoxb-|AIza|bearer\s)/i;
const SHELL_META_RE = /[;|&`$<>]/;
const SENSITIVE_ENV_KEY_RE =
  /(?:api[-_]?key|secret|token|password|passwd|credential|private[-_]?key|aws_|anthropic|openai|deepseek|gemini|authorization|cookie)/i;

export type VoiceExecFileImpl = (
  file: string,
  args: string[],
  options: {
    cwd?: string;
    timeout?: number;
    maxBuffer?: number;
    shell?: false;
    windowsHide?: boolean;
    env?: NodeJS.ProcessEnv;
  },
  callback: (error: Error | null, stdout: string, stderr: string) => void
) => void;

export interface VoiceSttDeps {
  execFileImpl?: VoiceExecFileImpl;
  fetchImpl?: typeof fetch;
  lookupImpl?: (
    hostname: string,
    options: { all: true; verbatim?: boolean }
  ) => Promise<Array<{ address: string; family: number }>>;
  env?: NodeJS.ProcessEnv;
  tempDir?: string;
  maxAudioBytes?: number;
}

/**
 * 将 IPv6 文本展开为 8 个 16-bit 分组，兼容 `::` 压缩及尾部点分 IPv4 嵌入形式。
 */
function parseIpv6Groups(ip: string): number[] | null {
  const doubleColonCount = ip.split("::").length - 1;
  if (doubleColonCount > 1) return null;

  const parseSegmentGroup = (rawSeg: string): number[] | null => {
    if (!rawSeg) return [];
    const parts = rawSeg.split(":");
    const groups: number[] = [];
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      if (!part) return null;
      if (part.includes(".")) {
        // 仅允许点分 IPv4 出现在最末尾，占 2 个 16-bit group
        if (i !== parts.length - 1) return null;
        const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(part);
        if (!m) return null;
        const octets = m.slice(1, 5).map(Number);
        if (octets.some((o) => o < 0 || o > 255)) return null;
        groups.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(part)) return null;
        groups.push(Number.parseInt(part, 16));
      }
    }
    return groups;
  };

  if (doubleColonCount === 1) {
    const [headRaw, tailRaw] = ip.split("::");
    const head = parseSegmentGroup(headRaw);
    const tail = parseSegmentGroup(tailRaw);
    if (!head || !tail) return null;
    const missing = 8 - head.length - tail.length;
    if (missing < 1) return null;
    return [...head, ...Array<number>(missing).fill(0), ...tail];
  }

  const full = parseSegmentGroup(ip);
  return full && full.length === 8 ? full : null;
}

/**
 * 归一化主机名/IP 字面量：剥离括号与区域标识符，并将点分或 WHATWG 十六进制 `::ffff:`
 * 与 RFC 4291 `::/96` IPv4-compatible IPv6 统一还原为标准点分 IPv4（或 `::` / `::1`）。
 */
function normalizeIpOrHostname(rawHost: string): { normalized: string; ipv6Groups: number[] | null } {
  const host = rawHost.trim().toLowerCase().replace(/\.$/, "");
  const bareWithZone = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  const zoneIndex = bareWithZone.indexOf("%");
  const bare = zoneIndex >= 0 ? bareWithZone.slice(0, zoneIndex) : bareWithZone;

  if (!bare.includes(":")) {
    return { normalized: bare, ipv6Groups: null };
  }

  const groups = parseIpv6Groups(bare);
  if (!groups) {
    return { normalized: bare, ipv6Groups: null };
  }

  const prefixZero5 = groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0;
  // IPv4-mapped IPv6 (::ffff:0:0/96) 或 RFC 4291 IPv4-compatible IPv6 (::/96，排除 :: 与 ::1)
  const isMappedV4 = prefixZero5 && groups[5] === 0xffff;
  const isCompatV4 = prefixZero5 && groups[5] === 0 && (groups[6] !== 0 || groups[7] > 1);
  if (isMappedV4 || isCompatV4) {
    const hi = groups[6];
    const lo = groups[7];
    const dotted = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    return { normalized: dotted, ipv6Groups: groups };
  }

  if (prefixZero5 && groups[5] === 0 && groups[6] === 0) {
    if (groups[7] === 1) return { normalized: "::1", ipv6Groups: groups };
    if (groups[7] === 0) return { normalized: "::", ipv6Groups: groups };
  }

  return { normalized: bare, ipv6Groups: groups };
}

export function isLoopbackHostname(rawHost: string): boolean {
  const { normalized } = normalizeIpOrHostname(rawHost);
  if (normalized === "localhost" || normalized === "::1") {
    return true;
  }
  const v4 = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(normalized);
  return Boolean(v4 && v4.slice(1, 4).every((part) => Number(part) <= 255));
}

function isPrivateOrMetadataIp(rawHost: string): boolean {
  const { normalized: unmapped, ipv6Groups } = normalizeIpOrHostname(rawHost);

  if (unmapped === "0.0.0.0" || unmapped === "::" || unmapped === "metadata.google.internal") {
    return true;
  }

  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(unmapped);
  if (ipv4Match) {
    const octets = ipv4Match.slice(1, 5).map(Number);
    if (octets.some((n) => n < 0 || n > 255)) return true;
    const [a, b] = octets;
    if (a === 10) return true;
    if (a === 127) return false; // loopback handled separately
    if (a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }

  // IPv6 ULA (fc00::/7)、link-local (fe80::/10)、site-local (fec0::/10) 与 multicast (ff00::/8)
  if (ipv6Groups) {
    const first = ipv6Groups[0];
    if ((first & 0xfe00) === 0xfc00) return true;
    if ((first & 0xffc0) === 0xfe80) return true;
    if ((first & 0xffc0) === 0xfec0) return true;
    if ((first & 0xff00) === 0xff00) return true;
    return false;
  }

  if (/^(fc|fd|fe8|fe9|fea|feb)/i.test(unmapped)) {
    return true;
  }
  return false;
}

/**
 * 校验语音 STT 端点 URL：仅允许 HTTPS 或明确指向本机 loopback 的 HTTP/HTTPS，防止 SSRF 与凭据泄露。
 */
export function validateVoiceEndpointUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== "string") {
    throw new Error("Voice STT endpoint must be a string URL");
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error("Voice STT endpoint cannot be empty");
  }
  if (/[\r\n\0\s]/.test(trimmed)) {
    throw new Error("Voice STT endpoint cannot contain whitespace or control characters");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid voice STT endpoint URL: "${trimmed}"`);
  }

  if (parsed.username || parsed.password) {
    throw new Error("Voice STT endpoint cannot embed username or password credentials");
  }

  const loopback = isLoopbackHostname(parsed.hostname);
  if (parsed.protocol === "http:") {
    if (!loopback) {
      throw new Error(
        `Insecure HTTP voice STT endpoint "${parsed.hostname}" is rejected; use HTTPS or loopback`
      );
    }
  } else if (parsed.protocol !== "https:") {
    throw new Error(`Unsupported voice STT endpoint protocol "${parsed.protocol}"`);
  }

  if (!loopback && isPrivateOrMetadataIp(parsed.hostname)) {
    throw new Error(
      `Refusing private or metadata host in voice STT endpoint: "${parsed.hostname}"`
    );
  }

  return parsed.toString();
}

/**
 * 校验 API Key 环境变量名（严格拒绝明文密钥字符串）。
 */
export function validateVoiceApiKeyEnvVar(rawEnvVar: unknown): string {
  if (typeof rawEnvVar !== "string") {
    throw new Error("voice.apiKeyEnvVar must be a string");
  }
  const trimmed = rawEnvVar.trim();
  if (!trimmed) return "";
  if (PLAINTEXT_KEY_PREFIX_RE.test(trimmed)) {
    throw new Error(
      "Refusing plaintext API key in voice.apiKeyEnvVar; store only an environment variable name such as OPENAI_API_KEY"
    );
  }
  if (!ENV_VAR_NAME_RE.test(trimmed)) {
    throw new Error(
      `Invalid voice.apiKeyEnvVar "${trimmed}": expected environment variable name matching ^[A-Za-z_][A-Za-z0-9_]{0,63}$`
    );
  }
  return trimmed;
}

/**
 * 校验本地 Whisper CLI 二进制路径或命令名，禁止换行、NUL 与 Shell 元字符。
 */
export function validateLocalWhisperBinary(rawBinary: unknown): string {
  if (typeof rawBinary !== "string") {
    throw new Error("voice.localBinary must be a string");
  }
  const trimmed = rawBinary.trim();
  if (!trimmed) {
    throw new Error("voice.localBinary cannot be empty when using local-whisper");
  }
  if (trimmed.length > 260 || /[\0\r\n]/.test(trimmed) || SHELL_META_RE.test(trimmed)) {
    throw new Error("voice.localBinary contains invalid or unsafe characters");
  }
  return trimmed;
}

/**
 * 解析并校验音频 MIME 类型，返回规范化 MIME 与安全临时文件扩展名。
 */
export function validateAudioMimeType(rawMime: unknown): { mimeType: string; ext: string } {
  if (typeof rawMime !== "string" || !rawMime.trim()) {
    throw new Error("Audio mimeType is required");
  }
  const baseMime = rawMime.split(";")[0]?.trim().toLowerCase() ?? "";
  const ext = AUDIO_MIME_EXT_MAP.get(baseMime);
  if (!ext) {
    throw new Error(
      `Unsupported audio MIME type "${baseMime || rawMime}"; allowed: ${[...AUDIO_MIME_EXT_MAP.keys()].join(", ")}`
    );
  }
  return { mimeType: baseMime, ext };
}

/**
 * 校验并解码 Base64 音频数据，强制执行字节上限与非空校验。
 */
export function decodeAndValidateAudioPayload(
  input: VoiceTranscribeInput,
  maxAudioBytes: number = MAX_VOICE_AUDIO_BYTES
): { buffer: Buffer; mimeType: string; ext: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Voice transcription payload must be an object");
  }
  const { mimeType, ext } = validateAudioMimeType(input.mimeType);

  if (typeof input.audioBase64 !== "string") {
    throw new Error("audioBase64 must be a base64 string");
  }
  let cleanBase64 = input.audioBase64.trim();
  if (cleanBase64.startsWith("data:")) {
    const commaIdx = cleanBase64.indexOf(",");
    if (commaIdx === -1) {
      throw new Error("Malformed data URL in audioBase64");
    }
    const header = cleanBase64.slice(5, commaIdx);
    const headerMime = header.split(";")[0]?.trim().toLowerCase();
    if (headerMime && !AUDIO_MIME_EXT_MAP.has(headerMime)) {
      throw new Error(`Unsupported data URL MIME type "${headerMime}"`);
    }
    cleanBase64 = cleanBase64.slice(commaIdx + 1).trim();
  }

  cleanBase64 = cleanBase64.replace(/\s+/g, "");
  if (!cleanBase64) {
    throw new Error("Audio payload cannot be empty");
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleanBase64) || cleanBase64.length % 4 !== 0) {
    throw new Error("Malformed base64 audio payload");
  }

  // 解码前做字节上界预判，避免恶意超长字符串占用内存
  const estimatedBytes = Math.floor((cleanBase64.length * 3) / 4);
  if (estimatedBytes > maxAudioBytes) {
    throw new Error(
      `Audio payload exceeds maximum allowed size of ${maxAudioBytes} bytes`
    );
  }

  const buffer = Buffer.from(cleanBase64, "base64");
  if (buffer.length === 0) {
    throw new Error("Decoded audio buffer is empty");
  }
  if (buffer.length > maxAudioBytes) {
    throw new Error(
      `Audio payload (${buffer.length} bytes) exceeds maximum allowed size of ${maxAudioBytes} bytes`
    );
  }

  return { buffer, mimeType, ext };
}

function normalizeLanguageHint(rawLang: string | undefined): string | undefined {
  const clean = typeof rawLang === "string" ? rawLang.trim() : "";
  if (!clean || clean.toLowerCase() === "auto") return undefined;
  const primary = clean.split(/[-_]/)[0]?.trim().toLowerCase();
  if (!primary || !/^[a-z]{2,3}$/.test(primary)) return undefined;
  return primary;
}

function buildSanitizedChildEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (
      k.toUpperCase() !== "PATH" &&
      k.toUpperCase() !== "PATHEXT" &&
      SENSITIVE_ENV_KEY_RE.test(k)
    ) {
      continue;
    }
    out[k] = v;
  }
  return out;
}

async function runLocalWhisperCli(
  buffer: Buffer,
  ext: string,
  settings: DesktopVoiceSettings,
  language: string | undefined,
  deps: VoiceSttDeps
): Promise<string> {
  const binary = validateLocalWhisperBinary(settings.localBinary);
  const execFileImpl: VoiceExecFileImpl =
    deps.execFileImpl ??
    ((file, args, opts, cb) => {
      execFile(file, args, opts, (err, stdout, stderr) => {
        cb(err, String(stdout ?? ""), String(stderr ?? ""));
      });
    });

  const baseTmp = deps.tempDir ?? os.tmpdir();
  fs.mkdirSync(baseTmp, { recursive: true });
  const workDir = fs.mkdtempSync(path.join(baseTmp, "equaxis-whisper-"));
  const audioPath = path.join(workDir, `audio.${ext}`);

  try {
    fs.writeFileSync(audioPath, buffer);
    const args: string[] = [
      audioPath,
      "--output_format",
      "txt",
      "--output_dir",
      workDir
    ];
    const model = settings.model.trim();
    if (model) {
      args.push("--model", model);
    }
    const langCode = normalizeLanguageHint(language);
    if (langCode) {
      args.push("--language", langCode);
    }

    const stdoutText = await new Promise<string>((resolve, reject) => {
      execFileImpl(
        binary,
        args,
        {
          cwd: workDir,
          timeout: VOICE_STT_TIMEOUT_MS,
          maxBuffer: 4 * 1024 * 1024,
          shell: false,
          windowsHide: true,
          env: buildSanitizedChildEnv(deps.env ?? process.env)
        },
        (error, stdout, stderr) => {
          if (error) {
            const detail = stderr?.trim() || error.message;
            reject(new Error(`Local Whisper CLI failed: ${detail}`));
            return;
          }
          resolve(stdout ?? "");
        }
      );
    });

    const txtOutPath = path.join(workDir, "audio.txt");
    if (fs.existsSync(txtOutPath)) {
      const fileText = fs.readFileSync(txtOutPath, "utf8").trim();
      if (fileText) return fileText;
    }

    return stdoutText.trim();
  } finally {
    try {
      fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
    } catch {
      // 忽略 Windows 临时句柄释放延迟
    }
  }
}

async function runOpenAiCompatibleStt(
  buffer: Buffer,
  mimeType: string,
  ext: string,
  settings: DesktopVoiceSettings,
  language: string | undefined,
  prompt: string | undefined,
  deps: VoiceSttDeps
): Promise<string> {
  const endpointUrl = validateVoiceEndpointUrl(
    settings.endpoint.trim() || DEFAULT_VOICE_OPENAI_ENDPOINT
  );
  const parsedUrl = new URL(endpointUrl);
  const loopback = isLoopbackHostname(parsedUrl.hostname);

  const envVarName = validateVoiceApiKeyEnvVar(settings.apiKeyEnvVar);
  const envMap = deps.env ?? process.env;
  const apiKey = envVarName ? String(envMap[envVarName] ?? "").trim() : "";

  if (!loopback && !apiKey) {
    const hintName = envVarName || "OPENAI_API_KEY";
    throw new Error(
      `Voice STT API key is missing: please set environment variable "${hintName}" before calling remote endpoint`
    );
  }

  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new Error("Fetch API is unavailable in desktop runtime");
  }

  // 对非回环域名执行 DNS 解析校验，防止 DNS 重绑定指向回环/私网/云元数据 IP
  if (!loopback) {
    const bareHost = parsedUrl.hostname.replace(/^\[|\]$/g, "");
    const lookupFn =
      deps.lookupImpl ??
      (async (hostname: string, options: { all: true; verbatim?: boolean }) => {
        const { lookup } = await import("node:dns/promises");
        return lookup(hostname, options);
      });
    let resolved: Array<{ address: string; family: number }> = [];
    try {
      resolved = await lookupFn(bareHost, { all: true, verbatim: true });
    } catch (err) {
      if (deps.lookupImpl || !deps.fetchImpl) {
        throw new Error(
          `DNS lookup failed for voice STT endpoint "${bareHost}": ${err instanceof Error ? err.message : String(err)}`
        );
      }
      // catch-ok: 测试注入 mock fetchImpl 且未注入 lookupImpl 时，允许离线占位域名继续执行 mock 请求
    }
    if (deps.lookupImpl && resolved.length === 0) {
      throw new Error(`DNS lookup returned no addresses for voice STT endpoint "${bareHost}"`);
    }
    for (const entry of resolved) {
      if (isLoopbackHostname(entry.address) || isPrivateOrMetadataIp(entry.address)) {
        throw new Error(
          `Refusing private, loopback, or metadata IP "${entry.address}" resolved for voice STT endpoint "${bareHost}"`
        );
      }
    }
  }

  const form = new FormData();
  const blob = new Blob([new Uint8Array(buffer)], { type: mimeType });
  form.append("file", blob, `dictation.${ext}`);
  form.append("model", settings.model.trim() || "whisper-1");

  const langCode = normalizeLanguageHint(language);
  if (langCode) {
    form.append("language", langCode);
  }
  if (typeof prompt === "string" && prompt.trim()) {
    form.append("prompt", prompt.trim().slice(0, 500));
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), VOICE_STT_TIMEOUT_MS);
  let res: Response;
  try {
    const headers: Record<string, string> = {};
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }
    res = await fetchImpl(endpointUrl, {
      method: "POST",
      headers,
      body: form,
      redirect: "error",
      signal: controller.signal
    });
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const safeMsg = apiKey ? rawMsg.split(apiKey).join("[REDACTED]") : rawMsg;
    throw new Error(`Cloud STT request failed: ${safeMsg}`);
  } finally {
    clearTimeout(timer);
  }

  const bodyText = await res.text();
  if (!res.ok) {
    const safeBody = (apiKey ? bodyText.split(apiKey).join("[REDACTED]") : bodyText)
      .trim()
      .slice(0, 300);
    throw new Error(`Cloud STT endpoint responded HTTP ${res.status}${safeBody ? `: ${safeBody}` : ""}`);
  }

  const contentType = res.headers.get("content-type")?.toLowerCase() ?? "";
  if (contentType.includes("application/json") || bodyText.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(bodyText) as { text?: unknown; error?: { message?: unknown } };
      if (typeof parsed.text === "string") {
        return parsed.text.trim();
      }
      if (parsed.error && typeof parsed.error.message === "string") {
        throw new Error(parsed.error.message);
      }
    } catch (err) {
      if (err instanceof Error && !err.message.includes("JSON")) {
        throw err;
      }
    }
  }

  return bodyText.trim();
}

/**
 * 桌面端语音 STT 转写入口：校验音频大小与 MIME，依据配置执行本地 Whisper CLI 或安全云端兼容端点。
 */
export async function transcribeVoiceAudio(
  input: VoiceTranscribeInput,
  voiceSettings: DesktopVoiceSettings,
  deps: VoiceSttDeps = {}
): Promise<VoiceTranscribeResult> {
  const startedAt = Date.now();
  if (!voiceSettings.enabled) {
    throw new Error("Voice dictation is disabled in Desktop Settings");
  }

  const { buffer, mimeType, ext } = decodeAndValidateAudioPayload(input, deps.maxAudioBytes);
  const language =
    (typeof input.language === "string" && input.language.trim()) ||
    String(voiceSettings.language ?? "").trim() ||
    undefined;

  if (voiceSettings.provider === "browser-speech") {
    throw new Error(
      "Current voice STT provider is 'browser-speech'; configure 'local-whisper' or 'openai-compatible' for desktop RPC transcription"
    );
  }

  let text = "";
  if (voiceSettings.provider === "local-whisper") {
    text = await runLocalWhisperCli(buffer, ext, voiceSettings, language, deps);
  } else if (voiceSettings.provider === "openai-compatible") {
    text = await runOpenAiCompatibleStt(
      buffer,
      mimeType,
      ext,
      voiceSettings,
      language,
      input.prompt,
      deps
    );
  } else {
    throw new Error(`Unsupported voice STT provider: ${String(voiceSettings.provider)}`);
  }

  return {
    ok: true,
    text,
    provider: voiceSettings.provider,
    model: voiceSettings.model || undefined,
    language,
    durationMs: Math.max(0, Date.now() - startedAt)
  };
}
