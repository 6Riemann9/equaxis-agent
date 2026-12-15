import { contextBridge, ipcRenderer, webFrame, webUtils, type IpcRendererEvent } from "electron";
import type {
  AgentStreamEvent,
  DeepLinkActionPayload,
  DesktopAppAction,
  EquaxisDesktopApi,
  PaEventPayload,
  PreviewServerState,
  PtyDataEvent,
  PtyExitEvent
} from "../shared/protocol.js";
import { DESKTOP_RPC_METHODS, type DesktopRpcApi } from "../shared/rpc/registry.js";

function subscribeEvent<T>(channel: string, listener: (payload: T) => void): () => void {
  const wrapped = (_event: IpcRendererEvent, payload: T) => {
    listener(payload);
  };
  ipcRenderer.on(channel, wrapped);
  return () => {
    ipcRenderer.removeListener(channel, wrapped);
  };
}

const IPC_REMOTE_PREFIX_RE = /^(?:Error:\s*)?Error invoking remote method '[^']+':\s*/i;
const LEADING_TYPED_ERROR_PREFIX_RE = /^(?:[A-Z][A-Za-z0-9_]*Error|Error):\s*/;

/**
 * 统一在 Electron Preload 出口剥离 `Error invoking remote method 'equaxis:...': <ErrorClass>:` 包装壳，
 * 避免全仓 130+ 处渲染层弹窗/横幅直接把原始 IPC 异常壳与内部类名暴露给用户。
 */
function cleanPreloadIpcError(err: unknown): Error {
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : String(err ?? "");
  let msg = raw.trim();
  for (let i = 0; i < 4; i += 1) {
    const stripped = msg.replace(IPC_REMOTE_PREFIX_RE, "").replace(LEADING_TYPED_ERROR_PREFIX_RE, "").trim();
    if (stripped === msg) break;
    msg = stripped;
  }
  const clean = new Error(msg || "Operation failed");
  if (err && typeof err === "object") {
    const rec = err as Record<string, unknown>;
    if (typeof rec.code === "string" && rec.code) {
      (clean as Error & { code?: string }).code = rec.code;
    }
    if (typeof rec.statusCode === "number") {
      (clean as Error & { statusCode?: number }).statusCode = rec.statusCode;
    }
  }
  return clean;
}

function invokeIpc<T = unknown>(channel: string, ...args: unknown[]): Promise<T> {
  return ipcRenderer.invoke(channel, ...args).catch((err: unknown) => {
    throw cleanPreloadIpcError(err);
  }) as Promise<T>;
}

/**
 * 基于单源 RPC 注册表动态生成普通对象形态的 ipcRenderer 代理。
 * 注意：Electron contextBridge 仅支持暴露可枚举自有函数属性，严禁使用 Proxy 包裹。
 */
function createPreloadRpcApi(): DesktopRpcApi {
  const entries = DESKTOP_RPC_METHODS.map((method) => [
    method,
    (params?: unknown) =>
      params === undefined
        ? invokeIpc(`equaxis:${method}`)
        : invokeIpc(`equaxis:${method}`, params)
  ]);
  return Object.fromEntries(entries) as DesktopRpcApi;
}

const api: EquaxisDesktopApi = {
  isElectron: true,
  platform: process.platform,
  ...createPreloadRpcApi(),

  onPtyData: (listener) => subscribeEvent<PtyDataEvent>("equaxis:event:pty.data", listener),
  onPtyExit: (listener) => subscribeEvent<PtyExitEvent>("equaxis:event:pty.exit", listener),
  onAgentEvent: (listener) => subscribeEvent<AgentStreamEvent>("equaxis:event:agent.event", listener),
  onPreviewEvent: (listener) =>
    subscribeEvent<PreviewServerState>("equaxis:event:preview.event", listener),
  onPaEvent: (handler) => subscribeEvent<PaEventPayload>("equaxis:event:pa.event", handler),
  onAppAction: (listener) =>
    subscribeEvent<DesktopAppAction>("equaxis:event:app.action", listener),
  onDeepLink: (listener) =>
    subscribeEvent<DeepLinkActionPayload>("equaxis:event:deep-link", listener),

  windowOpenSession: (input) => invokeIpc("equaxis:windowOpenSession", input),
  windowSetScope: (input) => invokeIpc("equaxis:windowSetScope", input),
  windowList: () => invokeIpc("equaxis:windowList"),
  mascotGesture: (action) => invokeIpc("equaxis:mascotGesture", action),
  mascotRemark: (kind) => invokeIpc("equaxis:mascotRemark", kind),
  resetMascotPosition: () => invokeIpc("equaxis:resetMascotPosition"),
  quickEntryStatus: (rejected) => invokeIpc("equaxis:quickEntryStatus", rejected),
  quickEntryDetect: (combo) => invokeIpc("equaxis:quickEntryDetect", combo),

  windowAction: (action) => invokeIpc("equaxis:windowAction", action),
  getZoomFactor: () => webFrame.getZoomFactor(),
  setZoomFactor: (factor) => {
    const numeric = typeof factor === "number" && Number.isFinite(factor) ? factor : 1;
    const clamped = Math.min(2, Math.max(0.6, Math.round(numeric * 100) / 100));
    webFrame.setZoomFactor(clamped);
    return webFrame.getZoomFactor();
  },
  openExternal: (url) => invokeIpc("equaxis:openExternal", url),
  openPath: (targetPath, options) => invokeIpc("equaxis:openPath", targetPath, options),
  getPathForFile: (file: File) => {
    try {
      const resolved = webUtils.getPathForFile(file);
      return typeof resolved === "string" && resolved.trim() ? resolved.trim() : null;
    } catch {
      return null;
    }
  },
  systemFlashAttention: () => invokeIpc("equaxis:systemFlashAttention"),
  systemReload: (params) => invokeIpc("equaxis:systemReload", params),
  registerMcpSandboxDoc: (html) => invokeIpc("equaxis:registerMcpSandboxDoc", html),
  clipboardReadText: () => invokeIpc<string>("equaxis:clipboardReadText"),
  clipboardWriteText: (text: string) => invokeIpc<void>("equaxis:clipboardWriteText", text)
};

contextBridge.exposeInMainWorld("equaxis", api);
