import { useSyncExternalStore } from "react";
import type { DesktopTtsSettings } from "@shared/protocol";
import {
  normalizeTtsSettings,
  splitTextForSpeech,
  TtsSentenceBuffer
} from "./tts-text-splitter";

export type TtsPlaybackStatus = "idle" | "connecting" | "playing";

export interface TtsVoiceOption {
  id: string;
  name: string;
  hasIcl: boolean;
  refText: string;
}

export interface TtsPlayerSnapshot {
  status: TtsPlaybackStatus;
  activeSpeechId: string | null;
  activeSessionId: string | null;
  lastError: string | null;
  lastTtfaMs: number | null;
}

export const TTS_UNAVAILABLE_COOLDOWN_MS = 90_000;

interface TtsQueueItem {
  gen: number;
  sentence: string;
  settings: DesktopTtsSettings;
  speechId: string | null;
  sessionId: string | null;
  interrupt: boolean;
  manual: boolean;
}

function normalizeEndpointKey(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

function readErrorTextAndCode(err: unknown): string {
  if (!err || typeof err !== "object") return String(err ?? "");
  const rec = err as { message?: unknown; code?: unknown; cause?: unknown };
  const parts: string[] = [];
  if (typeof rec.message === "string") parts.push(rec.message);
  if (typeof rec.code === "string") parts.push(rec.code);
  if (rec.cause && typeof rec.cause === "object") {
    const cause = rec.cause as { message?: unknown; code?: unknown };
    if (typeof cause.message === "string") parts.push(cause.message);
    if (typeof cause.code === "string") parts.push(cause.code);
  }
  return parts.join(" ");
}

/** 判断 TTS 请求错误是否属于本地服务不可达或连接拒绝类瞬断。 */
export function isTtsNetworkUnavailableError(err: unknown): boolean {
  if (err instanceof Error && err.name === "AbortError") return false;
  if (err instanceof TypeError) return true;
  const detail = readErrorTextAndCode(err);
  return /failed to fetch|fetch failed|econnrefused|err_connection_refused|connection refused|networkerror|network request failed|econnreset|ehostunreach|enetunreach|enotfound/i.test(
    detail
  );
}

const SERVER_SNAPSHOT: TtsPlayerSnapshot = Object.freeze({
  status: "idle",
  activeSpeechId: null,
  activeSessionId: null,
  lastError: null,
  lastTtfaMs: null
});

/** 查询本地 Qwen3-TTS 服务在线音色列表（含 `[ICL]` 支持状态）。 */
export async function fetchTtsVoices(
  rawEndpoint: string
): Promise<{ voices: TtsVoiceOption[]; defaultVoice: string }> {
  const endpoint = rawEndpoint.trim().replace(/\/+$/, "");
  if (!endpoint) {
    throw new Error("TTS service endpoint is empty");
  }
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), 5000) : null;
  try {
    const resp = await fetch(`${endpoint}/v1/voices`, {
      method: "GET",
      signal: ctrl?.signal
    });
    if (!resp.ok) {
      throw new Error(`TTS /v1/voices HTTP ${resp.status}`);
    }
    const data = (await resp.json()) as {
      voices?: Array<{ id?: string; name?: string; has_icl?: boolean; ref_text?: string }>;
      default?: string;
    };
    const voices: TtsVoiceOption[] = Array.isArray(data.voices)
      ? data.voices
          .filter((item) => item && typeof item.id === "string" && item.id.trim().length > 0)
          .map((item) => ({
            id: String(item.id),
            name: String(item.name || item.id),
            hasIcl: Boolean(item.has_icl),
            refText: typeof item.ref_text === "string" ? item.ref_text : ""
          }))
      : [];
    return {
      voices,
      defaultVoice: typeof data.default === "string" ? data.default : voices[0]?.id ?? ""
    };
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/**
 * 渲染进程单例流式 PCM 播放器：直连本地 `127.0.0.1:8880` Qwen3-TTS `/v1/audio/speech`，
 * 以 `24 kHz s16le` 分块写入 Web Audio `AudioBuffer` 并支持毫秒级打断与 GPU 锁释放。
 */
export class DesktopTtsPlayer {
  private audioCtx: AudioContext | null = null;
  private nextPlayTime = 0;
  private activeSources = new Set<AudioBufferSourceNode>();
  private queue: TtsQueueItem[] = [];
  private activeControllers = new Set<AbortController>();
  private isPumping = false;
  private generationSeq = 0;
  private streamBuffers = new Map<string, TtsSentenceBuffer>();
  private lastEndpoint = "";
  private lastAutoEndpoint = "";
  private lastAutoReadEnabled: boolean | null = null;
  private endpointUnavailableUntil = new Map<string, number>();
  private readonly now: () => number;
  private readonly cooldownMs: number;
  private listeners = new Set<() => void>();
  private snapshot: TtsPlayerSnapshot = SERVER_SNAPSHOT;

  constructor(opts?: { now?: () => number; cooldownMs?: number }) {
    this.now = opts?.now ?? (() => Date.now());
    this.cooldownMs = opts?.cooldownMs ?? TTS_UNAVAILABLE_COOLDOWN_MS;
  }

  getSnapshot = (): TtsPlayerSnapshot => this.snapshot;

  /** 判断指定 TTS 端点当前是否处于不可达熔断冷却窗口内。 */
  isEndpointUnavailable(endpoint: string): boolean {
    const key = normalizeEndpointKey(endpoint);
    if (!key) return false;
    const until = this.endpointUnavailableUntil.get(key);
    if (until === undefined) return false;
    if (this.now() >= until) {
      this.endpointUnavailableUntil.delete(key);
      return false;
    }
    return true;
  }

  /** 手动清除指定端点或全部端点的 TTS 不可达熔断冷却。 */
  resetCircuitBreaker(endpoint?: string): void {
    if (endpoint !== undefined) {
      const key = normalizeEndpointKey(endpoint);
      if (key) this.endpointUnavailableUntil.delete(key);
      return;
    }
    this.endpointUnavailableUntil.clear();
  }

  private markEndpointUnavailable(endpoint: string): void {
    const key = normalizeEndpointKey(endpoint);
    if (!key) return;
    this.endpointUnavailableUntil.set(key, this.now() + this.cooldownMs);
  }

  private syncAutoSettingsState(settings: DesktopTtsSettings): void {
    const endpoint = normalizeEndpointKey(settings.endpoint);
    const autoActive = Boolean(settings.enabled && settings.autoRead);
    if (this.lastAutoEndpoint && endpoint && endpoint !== this.lastAutoEndpoint) {
      this.endpointUnavailableUntil.delete(endpoint);
      this.endpointUnavailableUntil.delete(this.lastAutoEndpoint);
    }
    if (this.lastAutoReadEnabled === false && autoActive && endpoint) {
      this.endpointUnavailableUntil.delete(endpoint);
    }
    if (endpoint) this.lastAutoEndpoint = endpoint;
    this.lastAutoReadEnabled = autoActive;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** 立即中止音频播放、清空待播队列并通知远端释放 GPU 锁。 */
  stop(notifyServer = true): void {
    const hadActivity =
      this.snapshot.status !== "idle" ||
      this.queue.length > 0 ||
      this.activeSources.size > 0 ||
      this.activeControllers.size > 0;
    const stopEndpoint = this.lastEndpoint;

    this.generationSeq += 1;
    this.queue = [];
    this.streamBuffers.clear();

    for (const ctrl of this.activeControllers) {
      try {
        ctrl.abort();
      } catch {
        // catch-ok: AbortController 已中止时忽略重复取消异常
      }
    }
    this.activeControllers.clear();

    for (const src of this.activeSources) {
      try {
        src.onended = null;
        src.stop();
      } catch {
        // catch-ok: 音频节点已停止或尚未启动时忽略异常
      }
    }
    this.activeSources.clear();
    this.nextPlayTime = this.audioCtx ? this.audioCtx.currentTime : 0;

    if (
      notifyServer &&
      hadActivity &&
      stopEndpoint &&
      !this.isEndpointUnavailable(stopEndpoint) &&
      typeof fetch === "function"
    ) {
      void fetch(`${stopEndpoint}/v1/audio/stop`, { method: "POST" }).catch(() => undefined);
    }

    this.setSnapshot({
      status: "idle",
      activeSpeechId: null,
      activeSessionId: null,
      lastError: null,
      lastTtfaMs: this.snapshot.lastTtfaMs
    });
  }

  /** 朗读指定完整文本（常用于单条助手消息重听或设置面板试听）。 */
  speakText(
    text: string,
    rawSettings?: Partial<DesktopTtsSettings> | null,
    opts?: { speechId?: string; sessionId?: string; interrupt?: boolean }
  ): void {
    const settings = normalizeTtsSettings(rawSettings);
    if (!settings.enabled || !settings.endpoint) return;
    const segments = splitTextForSpeech(text);
    if (segments.length === 0) return;

    this.stop(opts?.interrupt !== false);
    this.resetCircuitBreaker(settings.endpoint);
    this.lastEndpoint = settings.endpoint;
    const gen = this.generationSeq;
    const speechId = opts?.speechId ?? null;
    const sessionId = opts?.sessionId ?? null;

    segments.forEach((sentence, idx) => {
      this.queue.push({
        gen,
        sentence,
        settings,
        speechId,
        sessionId,
        interrupt: idx === 0 && opts?.interrupt !== false,
        manual: true
      });
    });

    this.setSnapshot({
      status: "connecting",
      activeSpeechId: speechId,
      activeSessionId: sessionId,
      lastError: null,
      lastTtfaMs: this.snapshot.lastTtfaMs
    });
    void this.pumpQueue();
  }

  /** 在收到会话流式 `text_delta` 时实时分句并排入播放队列。 */
  handleStreamDelta(
    sessionId: string,
    messageId: string,
    delta: string,
    rawSettings?: Partial<DesktopTtsSettings> | null
  ): void {
    const settings = normalizeTtsSettings(rawSettings);
    this.syncAutoSettingsState(settings);
    if (!settings.enabled || !settings.autoRead || !settings.endpoint || !delta) return;
    if (this.isEndpointUnavailable(settings.endpoint)) {
      this.clearStreamBuffers(sessionId);
      return;
    }

    const key = `${sessionId}\0${messageId}`;
    let buf = this.streamBuffers.get(key);
    if (!buf) {
      // 新消息开始时先把同会话上一条尚未收尾的缓冲冲刷出去，保证朗读顺序不错乱
      const prefix = `${sessionId}\0`;
      for (const [oldKey, oldBuf] of Array.from(this.streamBuffers.entries())) {
        if (oldKey.startsWith(prefix) && oldKey !== key) {
          const oldMsgId = oldKey.slice(prefix.length);
          const flushed = oldBuf.flush();
          this.streamBuffers.delete(oldKey);
          if (flushed.length > 0) {
            this.enqueueStreamSentences(sessionId, oldMsgId, flushed, settings);
          }
        }
      }
      buf = new TtsSentenceBuffer();
      this.streamBuffers.set(key, buf);
    }

    const sentences = buf.push(delta);
    if (sentences.length === 0) return;

    this.enqueueStreamSentences(sessionId, messageId, sentences, settings);
  }

  /** 在当前会话输出结束或收尾时冲刷尚未成句的尾部文本。 */
  flushStream(sessionId: string, rawSettings?: Partial<DesktopTtsSettings> | null): void {
    const settings = normalizeTtsSettings(rawSettings);
    this.syncAutoSettingsState(settings);
    if (this.isEndpointUnavailable(settings.endpoint)) {
      this.clearStreamBuffers(sessionId);
      return;
    }
    const prefix = `${sessionId}\0`;
    for (const [key, buf] of Array.from(this.streamBuffers.entries())) {
      if (!key.startsWith(prefix)) continue;
      const messageId = key.slice(prefix.length);
      const sentences = buf.flush();
      this.streamBuffers.delete(key);
      if (sentences.length > 0 && settings.enabled && settings.autoRead && settings.endpoint) {
        this.enqueueStreamSentences(sessionId, messageId, sentences, settings);
      }
    }
  }

  /** 清理指定会话（或全部会话）尚未发出的分句缓冲。 */
  clearStreamBuffers(sessionId?: string): void {
    if (!sessionId) {
      this.streamBuffers.clear();
      return;
    }
    const prefix = `${sessionId}\0`;
    for (const key of Array.from(this.streamBuffers.keys())) {
      if (key.startsWith(prefix)) {
        this.streamBuffers.delete(key);
      }
    }
  }

  private enqueueStreamSentences(
    sessionId: string,
    messageId: string,
    sentences: string[],
    settings: DesktopTtsSettings
  ): void {
    if (this.isEndpointUnavailable(settings.endpoint)) return;
    this.lastEndpoint = settings.endpoint;
    const gen = this.generationSeq;
    const speechId = `stream:${sessionId}:${messageId}`;
    const wasIdle = this.snapshot.status === "idle";

    for (const sentence of sentences) {
      this.queue.push({
        gen,
        sentence,
        settings,
        speechId,
        sessionId,
        interrupt: false,
        manual: false
      });
    }

    if (wasIdle) {
      this.setSnapshot({
        status: "connecting",
        activeSpeechId: speechId,
        activeSessionId: sessionId,
        lastError: null,
        lastTtfaMs: this.snapshot.lastTtfaMs
      });
    } else if (this.snapshot.activeSpeechId !== speechId) {
      this.setSnapshot({
        ...this.snapshot,
        activeSpeechId: speechId,
        activeSessionId: sessionId
      });
    }
    void this.pumpQueue();
  }

  private ensureAudioContext(): AudioContext | null {
    if (typeof window === "undefined") return null;
    const Ctor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return null;

    if (!this.audioCtx || this.audioCtx.state === "closed") {
      this.audioCtx = new Ctor({ sampleRate: 24000 });
      this.nextPlayTime = 0;
    }
    if (this.audioCtx.state === "suspended") {
      void this.audioCtx.resume().catch(() => undefined);
    }
    return this.audioCtx;
  }

  private async pumpQueue(): Promise<void> {
    if (this.isPumping) return;
    this.isPumping = true;

    try {
      while (this.queue.length > 0) {
        const item = this.queue.shift()!;
        if (item.gen !== this.generationSeq) continue;
        if (!item.manual && this.isEndpointUnavailable(item.settings.endpoint)) continue;

        const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
        if (ctrl) this.activeControllers.add(ctrl);

        try {
          await this.streamOneSentence(item, ctrl?.signal);
        } catch (err) {
          if (item.gen !== this.generationSeq) break;
          const isAbort = err instanceof Error && err.name === "AbortError";
          if (!isAbort) {
            const msg = err instanceof Error ? err.message : String(err);
            if (isTtsNetworkUnavailableError(err)) {
              this.markEndpointUnavailable(item.settings.endpoint);
              this.queue = this.queue.filter(
                (q) =>
                  q.gen !== item.gen &&
                  normalizeEndpointKey(q.settings.endpoint) !==
                    normalizeEndpointKey(item.settings.endpoint)
              );
              this.clearStreamBuffers(item.sessionId ?? undefined);
              this.setSnapshot({
                ...this.snapshot,
                lastError: item.manual ? msg : null
              });
            } else {
              // 单句出错时清空同一轮后续排队，防止反复报错弹轰炸
              this.queue = this.queue.filter((q) => q.gen !== item.gen);
              this.setSnapshot({
                ...this.snapshot,
                lastError: msg
              });
            }
            break;
          }
        } finally {
          if (ctrl) this.activeControllers.delete(ctrl);
        }
      }
    } finally {
      this.isPumping = false;
      this.maybeFinishPlayback(this.generationSeq);
    }
  }

  private async streamOneSentence(item: TtsQueueItem, signal?: AbortSignal): Promise<void> {
    if (typeof fetch !== "function") return;
    const ctx = this.ensureAudioContext();
    if (!ctx) return;

    const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
    const resp = await fetch(`${item.settings.endpoint}/v1/audio/speech`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "qwen3-tts-0.6b",
        input: item.sentence,
        voice: item.settings.voice,
        use_icl: item.settings.useIcl,
        temperature: item.settings.temperature,
        response_format: "pcm",
        stream: true,
        interrupt: item.interrupt
      }),
      signal
    });

    if (!resp.ok) {
      throw new Error(`TTS HTTP ${resp.status}`);
    }
    if (!resp.body) {
      throw new Error("TTS response body is empty");
    }

    const headerSr = Number(resp.headers.get("X-Sample-Rate"));
    const sampleRate = Number.isFinite(headerSr) && headerSr >= 8000 ? headerSr : 24000;
    const reader = resp.body.getReader();
    let leftover = new Uint8Array(0);
    let recordedTtfa = false;

    while (true) {
      const { value, done } = await reader.read();
      if (done || item.gen !== this.generationSeq) {
        if (item.gen !== this.generationSeq) {
          void reader.cancel().catch(() => undefined);
        }
        break;
      }
      if (!value || value.length === 0) continue;

      if (!recordedTtfa) {
        recordedTtfa = true;
        const nowTs = typeof performance !== "undefined" ? performance.now() : Date.now();
        const ttfaMs = Math.round(nowTs - t0);
        this.setSnapshot({
          status: "playing",
          activeSpeechId: item.speechId,
          activeSessionId: item.sessionId,
          lastError: null,
          lastTtfaMs: ttfaMs
        });
      }

      const combined = new Uint8Array(leftover.length + value.length);
      combined.set(leftover);
      combined.set(value, leftover.length);
      const evenLen = combined.length - (combined.length % 2);
      leftover = combined.slice(evenLen);
      if (evenLen === 0) continue;

      const i16 = new Int16Array(combined.buffer, 0, evenLen / 2);
      const f32 = new Float32Array(i16.length);
      for (let i = 0; i < i16.length; i += 1) {
        f32[i] = i16[i]! / 32768.0;
      }

      const buf = ctx.createBuffer(1, f32.length, sampleRate);
      buf.getChannelData(0).set(f32);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(ctx.destination);

      const now = ctx.currentTime;
      if (this.nextPlayTime < now + 0.03) {
        this.nextPlayTime = now + 0.03;
      }
      src.start(this.nextPlayTime);
      this.nextPlayTime += buf.duration;

      this.activeSources.add(src);
      src.onended = () => {
        this.activeSources.delete(src);
        this.maybeFinishPlayback(item.gen);
      };
    }
  }

  private maybeFinishPlayback(expectedGen: number): void {
    if (expectedGen !== this.generationSeq) return;
    if (this.isPumping || this.queue.length > 0 || this.activeSources.size > 0) return;
    if (this.snapshot.status === "idle") return;
    this.setSnapshot({
      status: "idle",
      activeSpeechId: null,
      activeSessionId: null,
      lastError: this.snapshot.lastError,
      lastTtfaMs: this.snapshot.lastTtfaMs
    });
  }

  private setSnapshot(next: TtsPlayerSnapshot): void {
    const prev = this.snapshot;
    if (
      prev.status === next.status &&
      prev.activeSpeechId === next.activeSpeechId &&
      prev.activeSessionId === next.activeSessionId &&
      prev.lastError === next.lastError &&
      prev.lastTtfaMs === next.lastTtfaMs
    ) {
      return;
    }
    this.snapshot = next;
    for (const listener of this.listeners) {
      listener();
    }
  }
}

export const desktopTtsPlayer = new DesktopTtsPlayer();

/** 在 React 组件与测试 SSR 中安全订阅全局流式 TTS 播放状态。 */
export function useTtsPlayerSnapshot(): TtsPlayerSnapshot {
  return useSyncExternalStore(
    desktopTtsPlayer.subscribe,
    desktopTtsPlayer.getSnapshot,
    () => SERVER_SNAPSHOT
  );
}
