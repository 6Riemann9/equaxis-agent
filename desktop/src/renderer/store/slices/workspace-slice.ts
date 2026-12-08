import type { GitWorktreeInfo, PermissionMode } from "@shared/protocol";
import { sanitizeRunnableCommand } from "../../lib/chat-interactions";
import { encodeUtf8ToBase64, getDesktopClient } from "../../lib/client";
import { resolveEffectiveProjectDefault } from "../../lib/model-identity";
import { resolveEffectiveDefaultPermissionMode } from "../../lib/permission-defaults";
import { resolveSessionMode } from "../../lib/session-order";
import { normalizeMcpAppResource, type McpAppResourceInput } from "../../lib/mcp-apps";
import {
  collectPanes,
  containsPane,
  insertPane,
  removePane as removeSplitLayoutPane
} from "../../lib/split-layout";
import { persistPaneLayout } from "./layout-slice";
import { emptyWorkspaceScopedCaches } from "./session-helpers";
import {
  isSameOrSubClientPath,
  makeLocalId,
  normalizeClientPath,
  storeEpochs,
  type DesktopSliceCreator,
  type TerminalTabItem,
  type WorkspaceSlice
} from "./types";

function stripAnsi(input: string): string {
  return input
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "");
}

// 记录 PTY 尚未返回前就已被用户关闭的终端 Tab ID，避免异步 spawn 完成后泄露孤儿 PTY 进程
const pendingClosedTerminalIds = new Set<string>();

/** 创建工作区、文件树/编辑器、Git、Worktree、终端与 Preview 状态 Slice */
export const createWorkspaceSlice: DesktopSliceCreator<WorkspaceSlice> = (set, get) => ({
  cwd: "",
  recentWorkspaces: [],
  gitStatus: null,
  gitDiff: null,
  worktrees: [],
  fileTree: [],
  treeLoading: false,
  previewFile: null,
  previewFileLoading: false,

  activeEditorPath: null,
  editorDrafts: {},
  editorDirty: {},
  editorSaving: false,

  previewState: null,
  activePreviewMcpApp: null,

  terminalTabs: [],
  activeTerminalTabId: null,
  pendingTerminalCommand: null,

  switchWorkspace: async (nextCwd) => {
    const trimmed = nextCwd.trim();
    if (!trimmed) return;
    const epoch = ++storeEpochs.workspace;
    storeEpochs.gitRefresh += 1;
    storeEpochs.fileTreeRefresh += 1;
    storeEpochs.governanceRefresh += 1;
    storeEpochs.sessionSelect += 1;

    const isProjectChanged = normalizeClientPath(trimmed) !== normalizeClientPath(get().cwd);
    const prevRecent = get().recentWorkspaces.filter(
      (p) => normalizeClientPath(p) !== normalizeClientPath(trimmed)
    );
    // 切换不同项目时立即清空旧项目瞬态缓存与活跃会话指针，避免编辑草稿、Git 差异与审批串入新项目
    set({
      cwd: trimmed,
      ...(isProjectChanged
        ? {
            ...emptyWorkspaceScopedCaches(),
            activeSessionId: null,
            activeSessionPath: null,
            activeSessionCwd: trimmed
          }
        : {
            previewFile: null,
            activeEditorPath: null
          }),
      recentWorkspaces: [trimmed, ...prevRecent].slice(0, 8)
    });

    await getDesktopClient()
      .switchWorkspace?.({ cwd: trimmed })
      .catch(() => undefined);
    if (storeEpochs.workspace !== epoch) return;

    const [projCfg] = await Promise.all([
      getDesktopClient()
        .projectConfigGet({ projectPath: trimmed })
        .catch(() => null),
      get().refreshModels()
    ]);
    if (storeEpochs.workspace !== epoch) return;

    const nextDefault = resolveEffectiveProjectDefault(projCfg);
    const nextPermDefault: PermissionMode | null = projCfg?.defaultPermissionMode || null;
    set({
      projectDefaultModel: nextDefault,
      projectDefaultPermissionMode: nextPermDefault,
      ...(nextDefault ? { activeModel: nextDefault } : {})
    });

    const curState = get();
    const targetPermMode = resolveEffectiveDefaultPermissionMode({
      projectDefaultPermissionMode: nextPermDefault,
      globalDefaultPermissionMode: curState.settings.code.defaultPermissionMode,
      sandboxed: Boolean(curState.bootstrap?.sandboxed),
      allowBypassInSandbox: curState.settings.code.allowBypassInSandbox
    });
    if (projCfg?.defaultPermissionMode || targetPermMode !== curState.permissionMode) {
      await curState.setPermissionMode(targetPermMode, { markExplicit: false });
      if (storeEpochs.workspace !== epoch) return;
    }

    await Promise.all([get().refreshWorkspace(trimmed), get().refreshProjects()]);
  },

  pickWorkspaceDirectory: async () => {
    const api = getDesktopClient();
    const chosen = await api.pickDirectory();
    if (chosen) {
      await get().switchWorkspace(chosen);
    }
  },

  refreshWorkspace: async (targetCwd) => {
    const cwd = targetCwd ?? get().cwd;
    if (!cwd) return;
    const epoch = storeEpochs.workspace;
    const api = getDesktopClient();

    set({ treeLoading: true });
    await Promise.all([
      get().refreshGit(cwd),
      get().refreshFileTree(cwd),
      api
        .sessionsList()
        .then(async (sessions) => {
          if (
            storeEpochs.workspace !== epoch ||
            normalizeClientPath(get().cwd) !== normalizeClientPath(cwd)
          ) {
            return;
          }
          const allSessions = Array.isArray(sessions) ? sessions : [];
          set({ sessions: allSessions });

          // 根据设置自动归档超时非活跃、未运行、非置顶会话
          const archivePolicy = get().settings.code.archiveInactiveSessions;
          const daysLimit =
            archivePolicy === "7d" ? 7 : archivePolicy === "14d" ? 14 : archivePolicy === "30d" ? 30 : 0;
          if (daysLimit > 0) {
            const cutoffMs = Date.now() - daysLimit * 86_400_000;
            const metaMap = get().sessionMeta;
            const stale = allSessions.filter((s) => {
              if (s.isRunning) return false;
              const meta = metaMap[s.id];
              if (meta?.pinned || meta?.archived) return false;
              const ts = Date.parse(s.updatedAt);
              return Number.isFinite(ts) && ts < cutoffMs;
            });
            for (const s of stale.slice(0, 12)) {
              void get().archiveSession(s.id, true);
            }
          }

          if (
            storeEpochs.workspace !== epoch ||
            normalizeClientPath(get().cwd) !== normalizeClientPath(cwd)
          ) {
            return;
          }

          // 过滤属于当前工作区（精确匹配或子目录 Worktree）的未归档 Code 会话作为自动选中候选
          const latestMetaMap = get().sessionMeta;
          const workspaceSessions = allSessions.filter(
            (s) =>
              resolveSessionMode(s.id, latestMetaMap) === "code" &&
              isSameOrSubClientPath(cwd, s.cwd) &&
              !latestMetaMap[s.id]?.archived
          );
          const currentActive = get().activeSessionId;
          const currentActiveSession = currentActive
            ? allSessions.find((s) => s.id === currentActive)
            : undefined;
          const activeValidInWorkspace = Boolean(
            currentActiveSession && isSameOrSubClientPath(cwd, currentActiveSession.cwd)
          );

          if (get().topMode !== "chat" && !activeValidInWorkspace) {
            if (workspaceSessions.length > 0) {
              await get().selectSession(workspaceSessions[0]);
            } else if (currentActive !== null) {
              set({
                activeSessionId: null,
                activeSessionPath: null,
                activeSessionCwd: cwd
              });
            }
          }
        })
        .catch(() => undefined),
      api
        .commandsList({ cwd })
        .then((slashCommands) => {
          if (
            storeEpochs.workspace !== epoch ||
            normalizeClientPath(get().cwd) !== normalizeClientPath(cwd)
          ) {
            return;
          }
          set({ slashCommands });
        })
        .catch(() => undefined),
      api
        .previewState({ cwd })
        .then((previewState) => {
          if (
            storeEpochs.workspace !== epoch ||
            normalizeClientPath(get().cwd) !== normalizeClientPath(cwd)
          ) {
            return;
          }
          set({ previewState });
        })
        .catch(() => undefined),
      get().refreshScheduled(cwd),
      get().refreshGovernance(cwd)
    ]);
  },

  refreshGit: async (targetCwd) => {
    const cwd = targetCwd ?? get().cwd;
    if (!cwd) return;
    const wEpoch = storeEpochs.workspace;
    const gEpoch = ++storeEpochs.gitRefresh;
    const api = getDesktopClient();
    const [gitStatus, gitDiff, worktrees] = await Promise.all([
      api.gitStatus({ cwd }).catch(() => null),
      api.gitDiff({ cwd }).catch(() => null),
      api.gitWorktrees({ cwd }).catch(() => [] as GitWorktreeInfo[])
    ]);
    if (storeEpochs.workspace !== wEpoch || storeEpochs.gitRefresh !== gEpoch || get().cwd !== cwd) {
      return;
    }
    set({ gitStatus, gitDiff, worktrees });
  },

  refreshFileTree: async (targetCwd) => {
    const cwd = targetCwd ?? get().cwd;
    if (!cwd) return;
    const wEpoch = storeEpochs.workspace;
    const fEpoch = ++storeEpochs.fileTreeRefresh;
    const api = getDesktopClient();
    set({ treeLoading: true });
    try {
      const fileTree = await api.fsTree({ root: cwd, depth: 3 });
      if (
        storeEpochs.workspace !== wEpoch ||
        storeEpochs.fileTreeRefresh !== fEpoch ||
        get().cwd !== cwd
      ) {
        return;
      }
      set({ fileTree, treeLoading: false });
    } catch {
      if (storeEpochs.workspace !== wEpoch || storeEpochs.fileTreeRefresh !== fEpoch) return;
      set({ treeLoading: false });
    }
  },

  openFilePreview: async (relPath) => {
    await get().openFileEditor(relPath);
  },

  openFileEditor: async (relPath) => {
    const cwd = get().cwd;
    if (!cwd || !relPath) return;
    const wEpoch = storeEpochs.workspace;
    const api = getDesktopClient();

    if (get().sidebarView !== "sessions") {
      get().setSidebarView("sessions");
    }
    if (get().topMode !== "code") {
      get().setTopMode("code");
    }
    get().openPane("files");
    set({
      previewFileLoading: true,
      activeEditorPath: relPath,
      rightPanelOpen: true,
      rightTab: "file"
    });

    try {
      const previewFile = await api.fsRead({ root: cwd, relPath, maxBytes: 512 * 1024 });
      if (storeEpochs.workspace !== wEpoch || normalizeClientPath(get().cwd) !== normalizeClientPath(cwd)) {
        return;
      }
      set((state) => {
        const keepDirty = Boolean(state.editorDirty[previewFile.relPath]);
        return {
          previewFile,
          previewFileLoading: false,
          activeEditorPath: previewFile.relPath,
          editorDrafts: keepDirty
            ? state.editorDrafts
            : {
                ...state.editorDrafts,
                [previewFile.relPath]: previewFile.content
              }
        };
      });
    } catch {
      if (storeEpochs.workspace === wEpoch) {
        set({ previewFileLoading: false });
      }
    }
  },

  setEditorDraft: (relPath, content) => {
    set((state) => ({
      editorDrafts: {
        ...state.editorDrafts,
        [relPath]: content
      },
      editorDirty: {
        ...state.editorDirty,
        [relPath]: true
      }
    }));
  },

  saveFileEditor: async (relPath) => {
    const cwd = get().cwd;
    const content = get().editorDrafts[relPath];
    if (!cwd || !relPath || typeof content !== "string") return false;
    const api = getDesktopClient();
    set({ editorSaving: true });
    try {
      await api.fsWrite({ root: cwd, relPath, content });
      set((state) => ({
        editorSaving: false,
        editorDirty: {
          ...state.editorDirty,
          [relPath]: false
        },
        previewFile:
          state.previewFile && state.previewFile.relPath === relPath
            ? { ...state.previewFile, content }
            : state.previewFile
      }));
      void get().refreshGit(cwd);
      return true;
    } catch (err) {
      set({
        editorSaving: false,
        permissionNotice: err instanceof Error ? err.message : String(err)
      });
      return false;
    }
  },

  discardGitFile: async (filePath) => {
    const cwd = get().cwd;
    if (!cwd) return;
    const api = getDesktopClient();
    await api.gitDiscard({ cwd, filePath });
    if (get().cwd === cwd) {
      await get().refreshGit(cwd);
    }
  },

  discardGitHunk: async (params) => {
    const cwd = get().cwd;
    if (!cwd) return;
    const api = getDesktopClient();
    await api.gitDiscardHunk({
      cwd,
      filePath: params.filePath,
      hunkIndex: params.hunkIndex,
      oldStart: params.oldStart,
      newStart: params.newStart,
      staged: params.staged
    });
    if (get().cwd !== cwd) return;
    await get().refreshGit(cwd);

    // 若当前编辑器正打开该文件且无未保存草稿，同步刷新编辑器预览内容
    const normTarget = params.filePath.replace(/\\/g, "/");
    const activePath = get().activeEditorPath;
    if (
      activePath &&
      activePath.replace(/\\/g, "/") === normTarget &&
      !get().editorDirty[activePath]
    ) {
      try {
        const refreshed = await api.fsRead({ root: cwd, relPath: activePath, maxBytes: 512 * 1024 });
        if (get().cwd === cwd) {
          set((state) => ({
            previewFile: refreshed,
            editorDrafts: state.editorDirty[refreshed.relPath]
              ? state.editorDrafts
              : {
                  ...state.editorDrafts,
                  [refreshed.relPath]: refreshed.content
                }
          }));
        }
      } catch {
        // 忽略后台预览刷新失败
      }
    }
  },

  createWorktree: async (branch, includeSync = true) => {
    const cwd = get().cwd;
    if (!cwd || !branch.trim()) return;
    const api = getDesktopClient();
    await api.gitWorktreeCreate({ cwd, branch: branch.trim(), includeSync });
    if (get().cwd === cwd) {
      await get().refreshGit(cwd);
    }
  },

  removeWorktree: async (worktreePath, force = false) => {
    const cwd = get().cwd;
    if (!cwd) return;
    const api = getDesktopClient();
    await api.gitWorktreeRemove({ cwd, worktreePath, force });
    if (get().cwd === cwd) {
      await get().refreshGit(cwd);
    }
  },

  startPreview: async (scriptName) => {
    const cwd = get().cwd;
    if (!cwd) return;
    const previewState = await getDesktopClient().previewStart({ cwd, scriptName });
    set({ previewState });
  },

  stopPreview: async () => {
    const cwd = get().cwd;
    if (!cwd) return;
    const previewState = await getDesktopClient().previewStop({ cwd });
    set({ previewState });
  },

  openPreviewTarget: async (target, opts) => {
    const cwd = get().cwd;
    const trimmed = target.trim();
    if (!cwd || !trimmed) return null;
    if (opts?.focusPane !== false) {
      if (get().sidebarView !== "sessions") {
        get().setSidebarView("sessions");
      }
      if (get().topMode !== "code") {
        get().setTopMode("code");
      }
      get().openPane("preview");
    }
    const next = await getDesktopClient().previewOpenTarget({ cwd, target: trimmed });
    set({ previewState: next });
    return next;
  },

  setPreviewState: (previewState) => set({ previewState }),

  openMcpAppInPreview: (resource) => {
    const normalizedResource = normalizeMcpAppResource(resource);
    if (!normalizedResource) {
      return;
    }
    set({
      activePreviewMcpApp: normalizedResource,
      rightPanelOpen: true,
      rightTab: "preview"
    });
    if (get().sidebarView !== "sessions") {
      get().setSidebarView?.("sessions");
    }
    if (get().topMode !== "code") {
      get().setTopMode?.("code");
    }
    get().openPane?.("preview");
  },

  clearPreviewMcpApp: () => set({ activePreviewMcpApp: null }),

  addTerminalTab: (cwdOverride) => {
    const cwd = cwdOverride ?? get().cwd;
    const id = makeLocalId("term");
    const index = get().terminalTabs.length + 1;
    const tab: TerminalTabItem = {
      id,
      ptyId: null,
      title: `Shell ${index}`,
      cwd,
      status: "connecting",
      recentOutput: ""
    };
    set((state) => {
      const nextLayout = containsPane(state.paneLayout, "terminal")
        ? state.paneLayout
        : insertPane(state.paneLayout, "terminal");
      if (nextLayout !== state.paneLayout) {
        persistPaneLayout(nextLayout);
      }
      return {
        terminalOpen: true,
        paneLayout: nextLayout,
        openPanes: collectPanes(nextLayout),
        terminalTabs: [...state.terminalTabs, tab],
        activeTerminalTabId: id
      };
    });
  },

  closeTerminalTab: async (tabId) => {
    const tab = get().terminalTabs.find((t) => t.id === tabId);
    if (tab?.ptyId) {
      await getDesktopClient().ptyKill({ id: tab.ptyId }).catch(() => undefined);
    } else if (tab) {
      pendingClosedTerminalIds.add(tabId);
    }
    set((state) => {
      const remaining = state.terminalTabs.filter((t) => t.id !== tabId);
      const nextActive =
        state.activeTerminalTabId === tabId
          ? remaining[remaining.length - 1]?.id ?? null
          : state.activeTerminalTabId;
      const nextLayout =
        remaining.length === 0
          ? removeSplitLayoutPane(state.paneLayout, "terminal")
          : state.paneLayout;
      if (nextLayout !== state.paneLayout) {
        persistPaneLayout(nextLayout);
      }
      return {
        terminalTabs: remaining,
        activeTerminalTabId: nextActive,
        terminalOpen: remaining.length > 0 ? state.terminalOpen : false,
        paneLayout: nextLayout,
        openPanes: collectPanes(nextLayout)
      };
    });
  },

  restartTerminalTab: async (tabId) => {
    const tab = get().terminalTabs.find((t) => t.id === tabId);
    if (!tab) return;
    if (tab.ptyId) {
      await getDesktopClient().ptyKill({ id: tab.ptyId }).catch(() => undefined);
    }
    set((state) => ({
      terminalTabs: state.terminalTabs.map((t) =>
        t.id === tabId ? { ...t, ptyId: null, status: "connecting", exitCode: null } : t
      )
    }));
  },

  setActiveTerminalTab: (activeTerminalTabId) => set({ activeTerminalTabId }),

  setTerminalTabPty: (tabId, ptyId, title) => {
    if (pendingClosedTerminalIds.delete(tabId) || !get().terminalTabs.some((t) => t.id === tabId)) {
      void getDesktopClient().ptyKill?.({ id: ptyId }).catch(() => undefined);
      return;
    }
    set((state) => ({
      terminalTabs: state.terminalTabs.map((t) =>
        t.id === tabId ? { ...t, ptyId, title: title ?? t.title, status: "ready" } : t
      )
    }));
  },

  markTerminalTabExited: (ptyId, exitCode) => {
    set((state) => ({
      terminalTabs: state.terminalTabs.map((t) =>
        t.ptyId === ptyId ? { ...t, status: "exited", exitCode } : t
      )
    }));
  },

  appendTerminalOutput: (ptyId, chunk) => {
    const clean = stripAnsi(chunk);
    if (!clean) return;
    set((state) => ({
      terminalTabs: state.terminalTabs.map((t) => {
        if (t.ptyId !== ptyId) return t;
        const combined = `${t.recentOutput}${clean}`;
        const sliced = combined.length > 4500 ? combined.slice(combined.length - 4500) : combined;
        return { ...t, recentOutput: sliced };
      })
    }));
  },

  runCommandInTerminal: (rawCommand) => {
    const cmd = sanitizeRunnableCommand(rawCommand);
    if (!cmd) return;
    const state = get();
    if (state.sidebarView !== "sessions") {
      state.setSidebarView?.("sessions");
    }
    if (state.topMode !== "code") {
      state.setTopMode?.("code");
    }
    state.openPane?.("terminal");
    const activeTab = state.terminalTabs.find((t) => t.id === state.activeTerminalTabId) ?? state.terminalTabs[0];
    if (activeTab?.ptyId && activeTab.status === "ready") {
      set({ pendingTerminalCommand: null });
      void getDesktopClient()
        .ptyWrite({
          id: activeTab.ptyId,
          dataBase64: encodeUtf8ToBase64(`${cmd}\r`)
        })
        .catch(() => undefined);
      return;
    }
    set({ pendingTerminalCommand: cmd });
    if (state.terminalTabs.length === 0) {
      state.addTerminalTab();
    }
  },

  consumePendingTerminalCommand: () => {
    const cmd = get().pendingTerminalCommand;
    if (cmd) {
      set({ pendingTerminalCommand: null });
    }
    return cmd;
  }
});
