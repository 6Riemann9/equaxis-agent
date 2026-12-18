import type { EquaxisDesktopApi } from "@shared/protocol";
import { decodeBase64ToUint8Array } from "../../lib/client";
import {
  clearSyncedPtySize,
  hasMountedPtyConsumer,
  sanitizeTerminalReplayOutput
} from "../../lib/terminal-helpers";
import { useDesktopStore } from "../../store/useDesktopStore";

const boundApis = new WeakSet<object>();

/**
 * 首次挂载终端后按 `api` 实例绑定一次持久 PTY 兜底监听：
 * 当用户切回 Chat 模式或折叠 MiniPaneRail 导致 `TerminalPane` 卸载时，
 * 仍持续同步后台 PTY 输出与退出态，同时避免将 `terminal-helpers` 拉入首屏主包。
 */
export function ensureBackgroundPtyListener(
  api: Partial<Pick<EquaxisDesktopApi, "onPtyData" | "onPtyExit">> | null | undefined
): void {
  if (!api || typeof api !== "object" || boundApis.has(api)) return;
  boundApis.add(api);

  const bgPtyDecoders = new Map<string, TextDecoder>();
  if (typeof api.onPtyData === "function") {
    api.onPtyData((ev) => {
      if (hasMountedPtyConsumer(ev.id)) return;
      const store = useDesktopStore.getState();
      if (!store.terminalTabs.some((tab) => tab.ptyId === ev.id)) {
        bgPtyDecoders.delete(ev.id);
        return;
      }
      try {
        const bytes = decodeBase64ToUint8Array(ev.dataBase64);
        let decoder = bgPtyDecoders.get(ev.id);
        if (!decoder) {
          decoder = new TextDecoder("utf-8", { fatal: false });
          bgPtyDecoders.set(ev.id, decoder);
        }
        const chunk = sanitizeTerminalReplayOutput(decoder.decode(bytes, { stream: true }));
        if (chunk) store.appendTerminalOutput(ev.id, chunk);
      } catch {
        // catch-ok: 忽略异常 base64 终端分片，避免影响后台 PTY 监听
      }
    });
  }

  if (typeof api.onPtyExit === "function") {
    api.onPtyExit((ev) => {
      if (hasMountedPtyConsumer(ev.id)) return;
      const store = useDesktopStore.getState();
      const decoder = bgPtyDecoders.get(ev.id);
      if (decoder) {
        const tail = sanitizeTerminalReplayOutput(decoder.decode());
        if (tail) store.appendTerminalOutput(ev.id, tail);
        bgPtyDecoders.delete(ev.id);
      }
      if (!store.terminalTabs.some((tab) => tab.ptyId === ev.id)) return;
      clearSyncedPtySize(ev.id);
      store.markTerminalTabExited(ev.id, ev.code);
    });
  }
}
