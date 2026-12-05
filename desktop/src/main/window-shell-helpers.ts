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
