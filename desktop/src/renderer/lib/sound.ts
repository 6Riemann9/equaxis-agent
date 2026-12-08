import type { NotificationSoundPreset } from "@shared/protocol";

let sharedAudioCtx: AudioContext | null = null;

function getAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return null;
  if (!sharedAudioCtx || sharedAudioCtx.state === "closed") {
    sharedAudioCtx = new AudioCtx();
  }
  if (sharedAudioCtx.state === "suspended") {
    void sharedAudioCtx.resume().catch(() => undefined);
  }
  return sharedAudioCtx;
}

function scheduleTone(
  ctx: AudioContext,
  startAt: number,
  freq: number,
  durationSec: number,
  peakGain: number,
  type: OscillatorType = "sine"
): void {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, startAt);

  gain.gain.setValueAtTime(0.0001, startAt);
  gain.gain.linearRampToValueAtTime(peakGain, startAt + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.0001, startAt + durationSec);

  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(startAt);
  osc.stop(startAt + durationSec + 0.02);
}

function playPresetTones(ctx: AudioContext, preset: NotificationSoundPreset): boolean {
  const now = ctx.currentTime;
  if (preset === "bell") {
    scheduleTone(ctx, now, 783.99, 0.32, 0.08, "sine");
    scheduleTone(ctx, now + 0.01, 1174.66, 0.28, 0.04, "triangle");
    scheduleTone(ctx, now + 0.14, 1046.5, 0.36, 0.075, "sine");
    return true;
  }
  // subtle
  scheduleTone(ctx, now, 587.33, 0.14, 0.055, "sine");
  scheduleTone(ctx, now + 0.085, 880.0, 0.2, 0.05, "sine");
  return true;
}

/**
 * 通过 Web Audio API 合成桌面提示音，无外部音频资源依赖。
 */
export function playNotificationSound(preset: NotificationSoundPreset): boolean {
  if (preset === "none") return false;
  try {
    const ctx = getAudioContext();
    if (!ctx) return false;
    if (ctx.state === "suspended") {
      void ctx
        .resume()
        .then(() => {
          playPresetTones(ctx, preset);
        })
        .catch(() => undefined);
      return true;
    }
    return playPresetTones(ctx, preset);
  } catch {
    return false;
  }
}
