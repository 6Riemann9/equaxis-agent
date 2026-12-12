import { contextBridge, ipcRenderer, webFrame, webUtils, type IpcRendererEvent } from "electron";
import type {
  AgentStreamEvent,
  DeepLinkActionPayload,
  DesktopAppAction,
  EquaxisDesktopApi,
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

/**
 * 基于单源 RPC 注册表动态生成普通对象形态的 ipcRenderer 代理。
 * 注意：Electron contextBridge 仅支持暴露可枚举自有函数属性，严禁使用 Proxy 包裹。
 */
function createPreloadRpcApi(): DesktopRpcApi {
  const entries = DESKTOP_RPC_METHODS.map((method) => [
    method,
    (params?: unknown) =>
      params === undefined
        ? ipcRenderer.invoke(`equaxis:${method}`)
        : ipcRenderer.invoke(`equaxis:${method}`, params)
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
  onAppAction: (listener) =>
    subscribeEvent<DesktopAppAction>("equaxis:event:app.action", listener),
  onDeepLink: (listener) =>
    subscribeEvent<DeepLinkActionPayload>("equaxis:event:deep-link", listener),

  windowOpenSession: (input) => ipcRenderer.invoke("equaxis:windowOpenSession", input),
  windowSetScope: (input) => ipcRenderer.invoke("equaxis:windowSetScope", input),
  windowList: () => ipcRenderer.invoke("equaxis:windowList"),

  windowAction: (action) => ipcRenderer.invoke("equaxis:windowAction", action),
  getZoomFactor: () => webFrame.getZoomFactor(),
  setZoomFactor: (factor) => {
    const numeric = typeof factor === "number" && Number.isFinite(factor) ? factor : 1;
    const clamped = Math.min(2, Math.max(0.6, Math.round(numeric * 100) / 100));
    webFrame.setZoomFactor(clamped);
    return webFrame.getZoomFactor();
  },
  openExternal: (url) => ipcRenderer.invoke("equaxis:openExternal", url),
  openPath: (targetPath, options) => ipcRenderer.invoke("equaxis:openPath", targetPath, options),
  getPathForFile: (file: File) => {
    try {
      const resolved = webUtils.getPathForFile(file);
      return typeof resolved === "string" && resolved.trim() ? resolved.trim() : null;
    } catch {
      return null;
    }
  },
  systemFlashAttention: () => ipcRenderer.invoke("equaxis:systemFlashAttention"),
  systemReload: (params) => ipcRenderer.invoke("equaxis:systemReload", params),
  registerMcpSandboxDoc: (html) => ipcRenderer.invoke("equaxis:registerMcpSandboxDoc", html)
};

contextBridge.exposeInMainWorld("equaxis", api);
