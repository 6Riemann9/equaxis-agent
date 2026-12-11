import type { EquaxisDesktopApi } from "@shared/protocol";
import { getDesktopClient } from "./client";

export const ZOOM_STORAGE_KEY = "equaxis.desktop.zoomFactor";
export const DEFAULT_ZOOM_FACTOR = 1;
export const MIN_ZOOM_FACTOR = 0.6;
export const MAX_ZOOM_FACTOR = 2;
export const ZOOM_STEPS: readonly number[] = [0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.33, 1.5, 1.75, 2];
export const ZOOM_CHANGED_EVENT = "equaxis:zoom-changed";

export interface ZoomControlOptions {
  api?: EquaxisDesktopApi;
  storage?: Pick<Storage, "getItem" | "setItem"> | null;
  doc?: Document | null;
}

/** 合法化并钳制页面缩放倍率至 [0.6, 2]，保留两位小数避免浮点漂移。 */
export function clampZoomFactor(factor: number): number {
  const numeric = typeof factor === "number" && Number.isFinite(factor) ? factor : DEFAULT_ZOOM_FACTOR;
  return Math.min(MAX_ZOOM_FACTOR, Math.max(MIN_ZOOM_FACTOR, Math.round(numeric * 100) / 100));
}

/** 按自然视觉刻度表步进放大或缩小一档。 */
export function stepZoomFactor(current: number, direction: "in" | "out"): number {
  const safe = clampZoomFactor(current);
  const eps = 0.005;
  if (direction === "in") {
    for (const step of ZOOM_STEPS) {
      if (step > safe + eps) return step;
    }
    return MAX_ZOOM_FACTOR;
  }
  for (let i = ZOOM_STEPS.length - 1; i >= 0; i -= 1) {
    if (ZOOM_STEPS[i] < safe - eps) return ZOOM_STEPS[i];
  }
  return MIN_ZOOM_FACTOR;
}

/** 将缩放倍率格式化为百分比文本（如 `100%`、`125%`）。 */
export function formatZoomPercent(factor: number): string {
  return `${Math.round(clampZoomFactor(factor) * 100)}%`;
}

function resolveStorage(custom?: Pick<Storage, "getItem" | "setItem"> | null): Pick<Storage, "getItem" | "setItem"> | null {
  if (custom !== undefined) return custom;
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    // catch-ok: 受限宿主环境下 localStorage 读取异常时安全回退
    return null;
  }
}

/** 读取持久化的缩放倍率（异常或无记录时返回 1）。 */
export function readSavedZoomFactor(storage?: Pick<Storage, "getItem"> | null): number {
  const store = storage !== undefined ? storage : resolveStorage();
  if (!store) return DEFAULT_ZOOM_FACTOR;
  try {
    const raw = store.getItem(ZOOM_STORAGE_KEY);
    if (!raw) return DEFAULT_ZOOM_FACTOR;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? clampZoomFactor(parsed) : DEFAULT_ZOOM_FACTOR;
  } catch {
    // catch-ok: 本地存储解析失败时按默认 100% 返回
    return DEFAULT_ZOOM_FACTOR;
  }
}

/** 获取当前活跃界面的真实缩放倍率（优先读取 Electron 原生 zoomFactor）。 */
export function getCurrentAppZoomFactor(options: ZoomControlOptions = {}): number {
  const api = options.api ?? getDesktopClient();
  if (typeof api?.getZoomFactor === "function") {
    try {
      return clampZoomFactor(api.getZoomFactor());
    } catch {
      // catch-ok: Preload 读取 zoomFactor 失败时回退本地存储读取
    }
  }
  if (options.doc ?? (typeof document !== "undefined" ? document : null)) {
    const targetDoc = options.doc ?? document;
    const cssZoom = Number((targetDoc?.documentElement?.style as CSSStyleDeclaration & { zoom?: string })?.zoom);
    if (Number.isFinite(cssZoom) && cssZoom > 0) return clampZoomFactor(cssZoom);
  }
  return readSavedZoomFactor(options.storage);
}

/** 应用页面缩放倍率、持久化存储并广播变更事件（Electron 走 webFrame，Web 兜底 CSS zoom）。 */
export function applyAppZoomFactor(factor: number, options: ZoomControlOptions = {}): number {
  const target = clampZoomFactor(factor);
  const api = options.api ?? getDesktopClient();
  let applied = target;

  if (typeof api?.setZoomFactor === "function") {
    try {
      applied = clampZoomFactor(api.setZoomFactor(target));
    } catch {
      // catch-ok: Preload setZoomFactor 异常时降级 CSS zoom
      applied = target;
    }
  } else {
    const targetDoc = options.doc !== undefined ? options.doc : typeof document !== "undefined" ? document : null;
    const rootStyle = targetDoc?.documentElement?.style as (CSSStyleDeclaration & { zoom?: string }) | undefined;
    if (rootStyle) {
      rootStyle.zoom = applied === DEFAULT_ZOOM_FACTOR ? "" : String(applied);
    }
  }

  const store = resolveStorage(options.storage);
  if (store) {
    try {
      store.setItem(ZOOM_STORAGE_KEY, String(applied));
    } catch {
      // catch-ok: 隐私模式或存储配额已满时不阻断实时缩放效果
    }
  }

  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    try {
      const ev =
        typeof CustomEvent === "function"
          ? new CustomEvent(ZOOM_CHANGED_EVENT, { detail: { factor: applied } })
          : ({ type: ZOOM_CHANGED_EVENT } as Event);
      window.dispatchEvent(ev);
    } catch {
      // catch-ok: 非标准全局窗口对象不支持事件派发时安全忽略
    }
  }
  return applied;
}

export function zoomInApp(options: ZoomControlOptions = {}): number {
  return applyAppZoomFactor(stepZoomFactor(getCurrentAppZoomFactor(options), "in"), options);
}

export function zoomOutApp(options: ZoomControlOptions = {}): number {
  return applyAppZoomFactor(stepZoomFactor(getCurrentAppZoomFactor(options), "out"), options);
}

export function resetAppZoom(options: ZoomControlOptions = {}): number {
  return applyAppZoomFactor(DEFAULT_ZOOM_FACTOR, options);
}

export function restoreSavedAppZoom(options: ZoomControlOptions = {}): number {
  const saved = readSavedZoomFactor(options.storage);
  if (Math.abs(saved - DEFAULT_ZOOM_FACTOR) < 0.005 && Math.abs(getCurrentAppZoomFactor(options) - DEFAULT_ZOOM_FACTOR) < 0.005) {
    return DEFAULT_ZOOM_FACTOR;
  }
  return applyAppZoomFactor(saved, options);
}
