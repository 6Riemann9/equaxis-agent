import fs from "node:fs";
import path from "node:path";

/**
 * Electron 主进程窗口壳层与远程通知编码辅助函数，保持 main/index.ts 精简可读。
 */

export interface TitleBarOverlayColors {
  color: string;
  symbolColor: string;
}

export function resolveTitleBarOverlayColors(isDark: boolean): TitleBarOverlayColors {
  return isDark
    ? { color: "#141722", symbolColor: "#ECE9E2" }
    : { color: "#F6F5F0", symbolColor: "#222731" };
}

/**
 * 托盘点击切换规则：仅当窗口可见且当前处于聚焦状态时才隐藏；
 * 若窗口在后台未聚焦或被最小化，点击托盘始终恢复显示并前置聚焦。
 */
export function handleTrayToggleWindow(win: {
  isDestroyed(): boolean;
  isVisible(): boolean;
  isMinimized(): boolean;
  isFocused(): boolean;
  hide(): void;
  restore(): void;
  show(): void;
  focus(): void;
} | null | undefined): "shown" | "hidden" | "noop" {
  if (!win || win.isDestroyed()) return "noop";
  if (win.isVisible() && !win.isMinimized() && win.isFocused()) {
    win.hide();
    return "hidden";
  }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  return "shown";
}

export async function runWithTimeout<T>(task: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
        if (typeof timer.unref === "function") timer.unref();
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 对包含非 ASCII 字符的 HTTP Header 值执行 RFC 2047 UTF-8 Base64 编码，
 * 避免 Undici / Node `fetch` 抛出 ByteString 异常。
 */
export function encodeRfc2047Header(raw: string, maxLength = 120): string {
  const sanitized = String(raw ?? "")
    .replace(/[\r\n\0]+/g, " ")
    .trim()
    .slice(0, maxLength);
  if (!sanitized) return "";
  if (/^[\x20-\x7E]+$/.test(sanitized)) return sanitized;
  const b64 = Buffer.from(sanitized, "utf8").toString("base64");
  return `=?UTF-8?B?${b64}?=`;
}

/**
 * 采集主进程与 Preload 核心构建产物的尺寸和修改时间指纹；文件缺失时不抛错，标记为 `missing`。
 */
export function computeMainArtifactsSignature(desktopRoot: string): string {
  const relTargets = [
    path.join("dist", "main", "index.mjs"),
    path.join("dist", "preload", "index.cjs"),
    path.join("dist", "main", "session-index-worker.mjs")
  ];
  return relTargets
    .map((rel) => {
      const abs = path.join(desktopRoot, rel);
      try {
        const st = fs.statSync(abs);
        return `${rel}:${st.size}:${Math.trunc(st.mtimeMs)}`;
      } catch {
        return `${rel}:missing`;
      }
    })
    .join("|");
}

/**
 * 根据重载模式及开发态产物指纹差异，决定原地清空缓存刷新页面还是优雅重启整个应用。
 */
export function decideSystemReloadAction(params: {
  mode?: "smart" | "renderer" | "relaunch";
  isPackaged: boolean;
  bootSignature: string;
  currentSignature: string;
}): "reload" | "relaunch" {
  if (params.mode === "relaunch") return "relaunch";
  if (params.mode === "renderer") return "reload";
  if (
    !params.isPackaged &&
    Boolean(params.bootSignature) &&
    Boolean(params.currentSignature) &&
    params.bootSignature !== params.currentSignature
  ) {
    return "relaunch";
  }
  return "reload";
}

/** 开发态守护进程（dev.mjs）约定的主动重启退出码：保留 Vite 服务，仅重启桌面主进程与桥接服务 */
export const DEV_SUPERVISOR_RESTART_EXIT_CODE = 75;

/**
 * 判定当前进程在重启时应退出交由开发守护进程拉起（`supervisor-exit`），还是自行调用 `app.relaunch()`。
 */
export function resolveRelaunchStrategy(
  env: Record<string, string | undefined> = process.env
): "supervisor-exit" | "self-relaunch" {
  return env?.EQUAXIS_DEV_SUPERVISOR === "1" ? "supervisor-exit" : "self-relaunch";
}

/**
 * 构建 `app.relaunch(...)` 参数：保留原启动可执行文件及入口脚本参数，移除避免弹出窗口的 `--hidden`。
 */
export function buildAppRelaunchOptions(params: {
  execPath: string;
  argv: readonly string[];
}): { execPath: string; args: string[] } {
  const args = Array.isArray(params.argv)
    ? params.argv
        .slice(1)
        .filter((arg): arg is string => typeof arg === "string" && arg.trim() !== "--hidden")
    : [];
  return {
    execPath: params.execPath,
    args
  };
}
