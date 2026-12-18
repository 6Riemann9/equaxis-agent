import type { EquaxisDesktopApi } from "@shared/protocol";
import { getDesktopClient } from "../../lib/client";

/**
 * 优先通过受信任 Electron IPC / Bridge 通道读取剪贴板文本，失败或不可用时回退浏览器 Clipboard API。
 */
export async function readTerminalClipboardText(
  api: Pick<EquaxisDesktopApi, "clipboardReadText"> = getDesktopClient()
): Promise<string> {
  try {
    if (typeof api.clipboardReadText === "function") {
      const text = await api.clipboardReadText();
      if (typeof text === "string") return text;
    }
  } catch {
    // catch-ok: Electron 主进程或 Bridge 剪贴板读取失败时回退至浏览器 Clipboard API
  }
  try {
    if (typeof navigator !== "undefined" && typeof navigator.clipboard?.readText === "function") {
      return await navigator.clipboard.readText();
    }
  } catch {
    // catch-ok: 浏览器环境剪贴板读取被拒或无焦点时返回空字符串，避免阻断终端交互
  }
  return "";
}

/** 优先通过受信任 Electron IPC / Bridge 通道写入剪贴板文本，失败或不可用时回退浏览器 Clipboard API。 */
export async function writeTerminalClipboardText(
  text: string,
  api: Pick<EquaxisDesktopApi, "clipboardWriteText"> = getDesktopClient()
): Promise<boolean> {
  if (!text) return false;
  if (typeof api.clipboardWriteText === "function") {
    try {
      await api.clipboardWriteText(text);
      return true;
    } catch {
      // catch-ok: Electron 主进程或 Bridge 剪贴板写入失败时回退至浏览器 Clipboard API
    }
  }
  if (typeof navigator !== "undefined" && typeof navigator.clipboard?.writeText === "function") {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // catch-ok: 浏览器环境剪贴板写入被拒时静默降级，避免中断终端操作
    }
  }
  return false;
}
