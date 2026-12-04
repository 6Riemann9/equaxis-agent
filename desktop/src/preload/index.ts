import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from "electron";
import type {
  AgentStreamEvent,
  EquaxisDesktopApi,
  PreviewServerState,
  PtyDataEvent,
  PtyExitEvent
} from "../shared/protocol.js";

function subscribeEvent<T>(channel: string, listener: (payload: T) => void): () => void {
  const wrapped = (_event: IpcRendererEvent, payload: T) => {
    listener(payload);
  };
  ipcRenderer.on(channel, wrapped);
  return () => {
    ipcRenderer.removeListener(channel, wrapped);
  };
}

const api: EquaxisDesktopApi = {
  isElectron: true,
  platform: process.platform,

  getBootstrap: () => ipcRenderer.invoke("equaxis:getBootstrap"),
  pickDirectory: () => ipcRenderer.invoke("equaxis:pickDirectory"),

  fsTree: (params) => ipcRenderer.invoke("equaxis:fsTree", params),
  fsSearch: (params) => ipcRenderer.invoke("equaxis:fsSearch", params),
  fsRead: (params) => ipcRenderer.invoke("equaxis:fsRead", params),
  fsWrite: (params) => ipcRenderer.invoke("equaxis:fsWrite", params),

  gitStatus: (params) => ipcRenderer.invoke("equaxis:gitStatus", params),
  gitDiff: (params) => ipcRenderer.invoke("equaxis:gitDiff", params),
  gitWorktrees: (params) => ipcRenderer.invoke("equaxis:gitWorktrees", params),
  gitWorktreeCreate: (params) => ipcRenderer.invoke("equaxis:gitWorktreeCreate", params),
  gitWorktreeRemove: (params) => ipcRenderer.invoke("equaxis:gitWorktreeRemove", params),
  gitDiscard: (params) => ipcRenderer.invoke("equaxis:gitDiscard", params),
  gitDiscardHunk: (params) => ipcRenderer.invoke("equaxis:gitDiscardHunk", params),

  ptySpawn: (params) => ipcRenderer.invoke("equaxis:ptySpawn", params),
  ptyWrite: (params) => ipcRenderer.invoke("equaxis:ptyWrite", params),
  ptyResize: (params) => ipcRenderer.invoke("equaxis:ptyResize", params),
  ptyKill: (params) => ipcRenderer.invoke("equaxis:ptyKill", params),
  onPtyData: (listener) => subscribeEvent<PtyDataEvent>("equaxis:event:pty.data", listener),
  onPtyExit: (listener) => subscribeEvent<PtyExitEvent>("equaxis:event:pty.exit", listener),

  setPermissionMode: (params) => ipcRenderer.invoke("equaxis:setPermissionMode", params),

  sessionsList: (params) => ipcRenderer.invoke("equaxis:sessionsList", params),
  sessionsRead: (params) => ipcRenderer.invoke("equaxis:sessionsRead", params),
  sessionsCreate: (params) => ipcRenderer.invoke("equaxis:sessionsCreate", params),

  agentSend: (params) => ipcRenderer.invoke("equaxis:agentSend", params),
  agentAbort: (params) => ipcRenderer.invoke("equaxis:agentAbort", params),
  agentCompact: (params) => ipcRenderer.invoke("equaxis:agentCompact", params),
  agentSetModel: (params) => ipcRenderer.invoke("equaxis:agentSetModel", params),
  agentSetThinkingLevel: (params) => ipcRenderer.invoke("equaxis:agentSetThinkingLevel", params),
  modelsList: () => ipcRenderer.invoke("equaxis:modelsList"),
  commandsList: (params) => ipcRenderer.invoke("equaxis:commandsList", params),
  onAgentEvent: (listener) => subscribeEvent<AgentStreamEvent>("equaxis:event:agent.event", listener),

  harnessSnapshot: (params) => ipcRenderer.invoke("equaxis:harnessSnapshot", params),
  memoryStats: (params) => ipcRenderer.invoke("equaxis:memoryStats", params),
  memorySearch: (params) => ipcRenderer.invoke("equaxis:memorySearch", params),
  memoryGraph: (params) => ipcRenderer.invoke("equaxis:memoryGraph", params),
  memoryEntity: (params) => ipcRenderer.invoke("equaxis:memoryEntity", params),
  approvalsList: (params) => ipcRenderer.invoke("equaxis:approvalsList", params),
  approvalsResolve: (params) => ipcRenderer.invoke("equaxis:approvalsResolve", params),

  previewState: (params) => ipcRenderer.invoke("equaxis:previewState", params),
  previewStart: (params) => ipcRenderer.invoke("equaxis:previewStart", params),
  previewStop: (params) => ipcRenderer.invoke("equaxis:previewStop", params),
  previewOpenTarget: (params) => ipcRenderer.invoke("equaxis:previewOpenTarget", params),
  onPreviewEvent: (listener) =>
    subscribeEvent<PreviewServerState>("equaxis:event:preview.event", listener),

  sessionMetaList: () => ipcRenderer.invoke("equaxis:sessionMetaList"),
  sessionMetaUpdate: (params) => ipcRenderer.invoke("equaxis:sessionMetaUpdate", params),
  sshHostsList: () => ipcRenderer.invoke("equaxis:sshHostsList"),
  scheduledList: (params) => ipcRenderer.invoke("equaxis:scheduledList", params),
  scheduledUpsert: (params) => ipcRenderer.invoke("equaxis:scheduledUpsert", params),
  scheduledDelete: (params) => ipcRenderer.invoke("equaxis:scheduledDelete", params),
  schedulesRunNow: (params) => ipcRenderer.invoke("equaxis:schedulesRunNow", params),
  companionOverview: (params) => ipcRenderer.invoke("equaxis:companionOverview", params),
  companionSubmitTask: (params) => ipcRenderer.invoke("equaxis:companionSubmitTask", params),
  connectorPoliciesGet: () => ipcRenderer.invoke("equaxis:connectorPoliciesGet"),
  connectorPoliciesSet: (params) => ipcRenderer.invoke("equaxis:connectorPoliciesSet", params),
  sideChatAsk: (params) => ipcRenderer.invoke("equaxis:sideChatAsk", params),

  settingsGet: () => ipcRenderer.invoke("equaxis:settingsGet"),
  settingsUpdate: (params) => ipcRenderer.invoke("equaxis:settingsUpdate", params),
  privacyOverview: (params) => ipcRenderer.invoke("equaxis:privacyOverview", params),
  usageSummary: (params) => ipcRenderer.invoke("equaxis:usageSummary", params),
  storageStats: (params) => ipcRenderer.invoke("equaxis:storageStats", params),
  storageClearCache: (params) => ipcRenderer.invoke("equaxis:storageClearCache", params),
  mcpServersGet: (params) => ipcRenderer.invoke("equaxis:mcpServersGet", params),
  mcpServersSave: (params) => ipcRenderer.invoke("equaxis:mcpServersSave", params),
  skillsList: (params) => ipcRenderer.invoke("equaxis:skillsList", params),
  skillsUpsert: (params) => ipcRenderer.invoke("equaxis:skillsUpsert", params),
  skillsDelete: (params) => ipcRenderer.invoke("equaxis:skillsDelete", params),
  extensionsList: (params) => ipcRenderer.invoke("equaxis:extensionsList", params),
  extensionsUpdate: (params) => ipcRenderer.invoke("equaxis:extensionsUpdate", params),
  settingsExport: (params) => ipcRenderer.invoke("equaxis:settingsExport", params),
  settingsImport: (params) => ipcRenderer.invoke("equaxis:settingsImport", params),

  modelsConfigGet: (params) => ipcRenderer.invoke("equaxis:modelsConfigGet", params),
  modelsProviderUpsert: (params) => ipcRenderer.invoke("equaxis:modelsProviderUpsert", params),
  modelsProviderDelete: (params) => ipcRenderer.invoke("equaxis:modelsProviderDelete", params),
  modelsSlotUpdate: (params) => ipcRenderer.invoke("equaxis:modelsSlotUpdate", params),
  modelsProviderTest: (params) => ipcRenderer.invoke("equaxis:modelsProviderTest", params),

  projectsList: () => ipcRenderer.invoke("equaxis:projectsList"),
  projectsAdd: (params) => ipcRenderer.invoke("equaxis:projectsAdd", params),
  projectsUpdate: (params) => ipcRenderer.invoke("equaxis:projectsUpdate", params),
  projectsRemove: (params) => ipcRenderer.invoke("equaxis:projectsRemove", params),
  projectConfigGet: (params) => ipcRenderer.invoke("equaxis:projectConfigGet", params),
  projectConfigUpdate: (params) => ipcRenderer.invoke("equaxis:projectConfigUpdate", params),
  sessionsListAll: (params) => ipcRenderer.invoke("equaxis:sessionsListAll", params),
  sessionsDelete: (params) => ipcRenderer.invoke("equaxis:sessionsDelete", params),
  sessionsReassign: (params) => ipcRenderer.invoke("equaxis:sessionsReassign", params),
  sessionsExport: (params) => ipcRenderer.invoke("equaxis:sessionsExport", params),
  sessionsCreateUnassigned: (params) =>
    ipcRenderer.invoke("equaxis:sessionsCreateUnassigned", params),
  notificationsDispatch: (params) =>
    ipcRenderer.invoke("equaxis:notificationsDispatch", params),
  notificationsTest: (params) =>
    ipcRenderer.invoke("equaxis:notificationsTest", params),
  systemCheckUpdates: () => ipcRenderer.invoke("equaxis:systemCheckUpdates"),
  browserStatus: () => ipcRenderer.invoke("equaxis:browserStatus"),
  browserDetect: () => ipcRenderer.invoke("equaxis:browserDetect"),
  browserTestConnection: (params) =>
    ipcRenderer.invoke("equaxis:browserTestConnection", params),
  browserLaunch: () => ipcRenderer.invoke("equaxis:browserLaunch"),
  browserStop: () => ipcRenderer.invoke("equaxis:browserStop"),
  browserNavigate: (params) => ipcRenderer.invoke("equaxis:browserNavigate", params),
  browserScreenshot: (params) => ipcRenderer.invoke("equaxis:browserScreenshot", params),
  browserClearProfile: () => ipcRenderer.invoke("equaxis:browserClearProfile"),

  windowAction: (action) => ipcRenderer.invoke("equaxis:windowAction", action),
  openExternal: (url) => ipcRenderer.invoke("equaxis:openExternal", url),
  openPath: (targetPath) => ipcRenderer.invoke("equaxis:openPath", targetPath),
  getPathForFile: (file: File) => {
    try {
      const resolved = webUtils.getPathForFile(file);
      return typeof resolved === "string" && resolved.trim() ? resolved.trim() : null;
    } catch {
      return null;
    }
  },
  systemFlashAttention: () => ipcRenderer.invoke("equaxis:systemFlashAttention")
};

contextBridge.exposeInMainWorld("equaxis", api);
