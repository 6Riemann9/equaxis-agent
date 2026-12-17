import fs from "node:fs";
import path from "node:path";

export interface WorkAreaRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WindowBoundsInput {
  width?: number;
  height?: number;
  x?: number;
  y?: number;
}

export interface WindowBoundsConstraints {
  defaultWidth?: number;
  defaultHeight?: number;
  minWidth?: number;
  minHeight?: number;
}

export interface ClampedWindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  minWidth: number;
  minHeight: number;
}

export interface WindowBoundsState {
  width: number;
  height: number;
  x?: number;
  y?: number;
  isMaximized: boolean;
}

export interface DisplayLike {
  workArea: WorkAreaRect;
}

export interface ScreenLike {
  getPrimaryDisplay: () => DisplayLike;
  getDisplayMatching?: (rect: { x: number; y: number; width: number; height: number }) => DisplayLike;
  on?: (event: "display-metrics-changed" | "display-removed", listener: () => void) => unknown;
  off?: (event: "display-metrics-changed" | "display-removed", listener: () => void) => unknown;
  removeListener?: (event: "display-metrics-changed" | "display-removed", listener: () => void) => unknown;
}

export interface WindowBoundsHostLike {
  isDestroyed: () => boolean;
  isMinimized?: () => boolean;
  isMaximized: () => boolean;
  getBounds: () => { x: number; y: number; width: number; height: number };
  getNormalBounds?: () => { x: number; y: number; width: number; height: number };
  setBounds: (bounds: { x: number; y: number; width: number; height: number }) => void;
  setMinimumSize: (width: number, height: number) => void;
  on: {
    (event: "resize", listener: () => void): unknown;
    (event: "move", listener: () => void): unknown;
    (event: "maximize", listener: () => void): unknown;
    (event: "unmaximize", listener: () => void): unknown;
    (event: "close", listener: (event: unknown) => void): unknown;
    (event: "closed", listener: () => void): unknown;
  };
  once?: (event: "closed", listener: () => void) => unknown;
}

const DEFAULT_WINDOW_WIDTH = 1440;
const DEFAULT_WINDOW_HEIGHT = 920;
const DEFAULT_MIN_WIDTH = 1024;
const DEFAULT_MIN_HEIGHT = 680;
const FALLBACK_WORK_AREA: WorkAreaRect = { x: 0, y: 0, width: 1440, height: 920 };

function normalizePositiveInt(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.max(1, Math.floor(value));
  }
  return fallback;
}

function normalizeWorkArea(workArea: Partial<WorkAreaRect> | null | undefined): WorkAreaRect {
  const x = typeof workArea?.x === "number" && Number.isFinite(workArea.x) ? Math.round(workArea.x) : 0;
  const y = typeof workArea?.y === "number" && Number.isFinite(workArea.y) ? Math.round(workArea.y) : 0;
  const width = normalizePositiveInt(workArea?.width, FALLBACK_WORK_AREA.width);
  const height = normalizePositiveInt(workArea?.height, FALLBACK_WORK_AREA.height);
  return { x, y, width, height };
}

/**
 * 将期望窗口尺寸与坐标严格钳制到当前显示器 `workArea`（排除任务栏后的可用工作区）内，
 * 同时根据工作区动态缩减有效 `minWidth` / `minHeight`，防止 150%/175% 高 DPI 小屏下窗口被任务栏遮挡或拒绝缩小。
 */
export function clampWindowBoundsToWorkArea(
  desired: WindowBoundsInput | null | undefined,
  workArea: WorkAreaRect,
  constraints?: WindowBoundsConstraints
): ClampedWindowBounds {
  const wa = normalizeWorkArea(workArea);
  const defaultWidth = normalizePositiveInt(constraints?.defaultWidth, DEFAULT_WINDOW_WIDTH);
  const defaultHeight = normalizePositiveInt(constraints?.defaultHeight, DEFAULT_WINDOW_HEIGHT);
  const requestedMinWidth = normalizePositiveInt(constraints?.minWidth, DEFAULT_MIN_WIDTH);
  const requestedMinHeight = normalizePositiveInt(constraints?.minHeight, DEFAULT_MIN_HEIGHT);

  const effectiveMinWidth = Math.min(requestedMinWidth, wa.width);
  const effectiveMinHeight = Math.min(requestedMinHeight, wa.height);

  const rawWidth = normalizePositiveInt(desired?.width, defaultWidth);
  const rawHeight = normalizePositiveInt(desired?.height, defaultHeight);
  const width = Math.max(effectiveMinWidth, Math.min(rawWidth, wa.width));
  const height = Math.max(effectiveMinHeight, Math.min(rawHeight, wa.height));

  const maxX = wa.x + wa.width - width;
  const maxY = wa.y + wa.height - height;

  const x =
    typeof desired?.x === "number" && Number.isFinite(desired.x)
      ? Math.min(Math.max(Math.round(desired.x), wa.x), maxX)
      : wa.x + Math.floor((wa.width - width) / 2);

  const y =
    typeof desired?.y === "number" && Number.isFinite(desired.y)
      ? Math.min(Math.max(Math.round(desired.y), wa.y), maxY)
      : wa.y + Math.floor((wa.height - height) / 2);

  return {
    x,
    y,
    width,
    height,
    minWidth: effectiveMinWidth,
    minHeight: effectiveMinHeight
  };
}

/**
 * 解析保存窗口位置或当前窗口所匹配的显示器可用工作区；当缺少 `screen` API 时安全回退默认值。
 */
export function resolveWorkAreaForBounds(
  screenApi: ScreenLike | null | undefined,
  bounds?: WindowBoundsInput | null
): WorkAreaRect {
  if (!screenApi) {
    return { ...FALLBACK_WORK_AREA };
  }
  try {
    if (
      bounds &&
      typeof bounds.x === "number" &&
      Number.isFinite(bounds.x) &&
      typeof bounds.y === "number" &&
      Number.isFinite(bounds.y) &&
      typeof bounds.width === "number" &&
      Number.isFinite(bounds.width) &&
      bounds.width > 0 &&
      typeof bounds.height === "number" &&
      Number.isFinite(bounds.height) &&
      bounds.height > 0 &&
      typeof screenApi.getDisplayMatching === "function"
    ) {
      const matched = screenApi.getDisplayMatching({
        x: Math.round(bounds.x),
        y: Math.round(bounds.y),
        width: Math.round(bounds.width),
        height: Math.round(bounds.height)
      });
      if (matched?.workArea) {
        return normalizeWorkArea(matched.workArea);
      }
    }
    const primary = screenApi.getPrimaryDisplay?.();
    if (primary?.workArea) {
      return normalizeWorkArea(primary.workArea);
    }
  } catch {
    // catch-ok: 无图形显示环境或屏幕枚举失败时安全回退默认工作区区域
  }
  return { ...FALLBACK_WORK_AREA };
}

/**
 * 解析窗口状态持久化文件完整路径（位于 `userData/window-bounds.json`）。
 */
export function resolveWindowBoundsFilePath(userDataDir: string): string {
  return path.join(userDataDir, "window-bounds.json");
}

/**
 * 安全读取磁盘上保存的窗口尺寸、坐标与最大化状态；文件不存在或格式损坏时返回 `null`。
 */
export function loadWindowBoundsState(stateFile: string): WindowBoundsState | null {
  if (!stateFile) return null;
  try {
    if (!fs.existsSync(stateFile)) return null;
    const rawText = fs.readFileSync(stateFile, "utf8");
    const parsed = JSON.parse(rawText) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    if (
      typeof parsed.width !== "number" ||
      !Number.isFinite(parsed.width) ||
      parsed.width <= 0 ||
      typeof parsed.height !== "number" ||
      !Number.isFinite(parsed.height) ||
      parsed.height <= 0
    ) {
      return null;
    }

    const result: WindowBoundsState = {
      width: Math.round(parsed.width),
      height: Math.round(parsed.height),
      isMaximized: Boolean(parsed.isMaximized)
    };
    if (typeof parsed.x === "number" && Number.isFinite(parsed.x)) {
      result.x = Math.round(parsed.x);
    }
    if (typeof parsed.y === "number" && Number.isFinite(parsed.y)) {
      result.y = Math.round(parsed.y);
    }
    return result;
  } catch {
    return null;
  }
}

/**
 * 以临时文件原子替换方式持久化窗口状态，防止异常退出时写坏 `window-bounds.json`。
 */
export function saveWindowBoundsState(stateFile: string, state: WindowBoundsState): boolean {
  if (!stateFile || !state || typeof state !== "object") return false;
  if (
    typeof state.width !== "number" ||
    !Number.isFinite(state.width) ||
    state.width <= 0 ||
    typeof state.height !== "number" ||
    !Number.isFinite(state.height) ||
    state.height <= 0
  ) {
    return false;
  }

  const payload: WindowBoundsState = {
    width: Math.round(state.width),
    height: Math.round(state.height),
    ...(typeof state.x === "number" && Number.isFinite(state.x) ? { x: Math.round(state.x) } : {}),
    ...(typeof state.y === "number" && Number.isFinite(state.y) ? { y: Math.round(state.y) } : {}),
    isMaximized: Boolean(state.isMaximized)
  };

  try {
    const dir = path.dirname(stateFile);
    fs.mkdirSync(dir, { recursive: true });
    const serialized = `${JSON.stringify(payload, null, 2)}\n`;
    const tmpFile = `${stateFile}.tmp-${process.pid}-${Date.now()}`;
    try {
      fs.writeFileSync(tmpFile, serialized, "utf8");
      fs.renameSync(tmpFile, stateFile);
    } catch {
      try {
        if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
      } catch {
        // catch-ok: 原子替换回退后清理临时文件失败不影响后续写盘
      }
      fs.writeFileSync(stateFile, serialized, "utf8");
    }
    return true;
  } catch {
    return false;
  }
}

export interface WindowBoundsControllerOptions {
  win: WindowBoundsHostLike;
  screenApi?: ScreenLike | null;
  stateFile: string | null;
  initialBounds: ClampedWindowBounds;
  initialIsMaximized?: boolean;
  constraints?: WindowBoundsConstraints;
  debounceMs?: number;
}

export interface WindowBoundsController {
  flushSave: () => void;
  clampNow: () => void;
  dispose: () => void;
}

function readValidRect(rect: WindowBoundsInput | null | undefined): {
  width: number;
  height: number;
  x?: number;
  y?: number;
} | null {
  if (
    !rect ||
    typeof rect.width !== "number" ||
    !Number.isFinite(rect.width) ||
    rect.width <= 0 ||
    typeof rect.height !== "number" ||
    !Number.isFinite(rect.height) ||
    rect.height <= 0
  ) {
    return null;
  }
  return {
    width: Math.round(rect.width),
    height: Math.round(rect.height),
    ...(typeof rect.x === "number" && Number.isFinite(rect.x) ? { x: Math.round(rect.x) } : {}),
    ...(typeof rect.y === "number" && Number.isFinite(rect.y) ? { y: Math.round(rect.y) } : {})
  };
}

/**
 * 绑定窗口 `resize` / `move` / `maximize` / `unmaximize` 防抖持久化，
 * 并在 `screen` 的 `display-metrics-changed` 事件触发时动态重算安全尺寸与坐标，
 * 于窗口销毁 (`closed`) 时准确移除监听器，彻底避免内存泄漏。
 */
export function attachWindowBoundsController(
  options: WindowBoundsControllerOptions
): WindowBoundsController {
  const { win, screenApi, stateFile, initialBounds, constraints } = options;
  const debounceMs =
    typeof options.debounceMs === "number" && Number.isFinite(options.debounceMs) && options.debounceMs >= 0
      ? Math.floor(options.debounceMs)
      : 250;

  let lastNormalBounds: { width: number; height: number; x?: number; y?: number } = {
    width: initialBounds.width,
    height: initialBounds.height,
    x: initialBounds.x,
    y: initialBounds.y
  };
  let persistMaximized = Boolean(options.initialIsMaximized);
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const captureState = (): WindowBoundsState | null => {
    if (win.isDestroyed()) return null;
    // Windows 最小化时 getBounds 会变成 (-32000, -32000, 160, 28)，直接跳过避免污染持久化状态
    if (win.isMinimized?.()) return null;

    if (win.isMaximized()) {
      const normal = readValidRect(win.getNormalBounds?.());
      if (normal) {
        lastNormalBounds = normal;
      }
      persistMaximized = true;
      return { ...lastNormalBounds, isMaximized: true };
    }

    const current = readValidRect(win.getBounds());
    if (current) {
      lastNormalBounds = current;
    }
    return { ...lastNormalBounds, isMaximized: persistMaximized };
  };

  const flushSave = (): void => {
    if (saveTimer !== null) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    if (!stateFile || disposed) return;
    const state = captureState();
    if (state) {
      saveWindowBoundsState(stateFile, state);
    }
  };

  const scheduleSave = (): void => {
    if (!stateFile || disposed) return;
    if (saveTimer !== null) {
      clearTimeout(saveTimer);
    }
    saveTimer = setTimeout(() => {
      saveTimer = null;
      flushSave();
    }, debounceMs);
    saveTimer.unref?.();
  };

  const onNormalGeometryChange = (): void => {
    if (!win.isDestroyed() && !win.isMinimized?.() && !win.isMaximized()) {
      // 仅当窗口处于正常态发生主动调整时清除延迟最大化标记
      persistMaximized = false;
    }
    scheduleSave();
  };

  const onMaximize = (): void => {
    persistMaximized = true;
    scheduleSave();
  };

  const onUnmaximize = (): void => {
    persistMaximized = false;
    scheduleSave();
  };

  const clampNow = (): void => {
    if (disposed || win.isDestroyed() || win.isMinimized?.()) return;
    if (win.isMaximized()) {
      const normal = readValidRect(win.getNormalBounds?.()) ?? lastNormalBounds;
      const wa = resolveWorkAreaForBounds(screenApi, normal);
      const clamped = clampWindowBoundsToWorkArea(normal, wa, constraints);
      win.setMinimumSize(clamped.minWidth, clamped.minHeight);
      return;
    }

    const current = win.getBounds();
    const wa = resolveWorkAreaForBounds(screenApi, current);
    const clamped = clampWindowBoundsToWorkArea(current, wa, constraints);
    // 先下调最小尺寸限制，否则高 DPI 下收缩窗口尺寸会被旧 minWidth/minHeight 拒绝
    win.setMinimumSize(clamped.minWidth, clamped.minHeight);
    if (
      clamped.x !== current.x ||
      clamped.y !== current.y ||
      clamped.width !== current.width ||
      clamped.height !== current.height
    ) {
      win.setBounds({
        x: clamped.x,
        y: clamped.y,
        width: clamped.width,
        height: clamped.height
      });
    }
  };

  const onDisplayMetricsChanged = (): void => {
    clampNow();
    scheduleSave();
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    if (saveTimer !== null) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    if (screenApi) {
      if (typeof screenApi.removeListener === "function") {
        screenApi.removeListener("display-metrics-changed", onDisplayMetricsChanged);
        screenApi.removeListener("display-removed", onDisplayMetricsChanged);
      } else if (typeof screenApi.off === "function") {
        screenApi.off("display-metrics-changed", onDisplayMetricsChanged);
        screenApi.off("display-removed", onDisplayMetricsChanged);
      }
    }
  };

  win.on("resize", onNormalGeometryChange);
  win.on("move", onNormalGeometryChange);
  win.on("maximize", onMaximize);
  win.on("unmaximize", onUnmaximize);
  win.on("close", flushSave);

  if (typeof win.once === "function") {
    win.once("closed", dispose);
  } else {
    win.on("closed", dispose);
  }

  screenApi?.on?.("display-metrics-changed", onDisplayMetricsChanged);
  screenApi?.on?.("display-removed", onDisplayMetricsChanged);

  return {
    flushSave,
    clampNow,
    dispose
  };
}
