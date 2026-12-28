import type { GitWorktreeInfo, PermissionMode } from "@shared/protocol";
import type { ComposerAttachment } from "../../lib/composer-attachments";
import { sanitizeRunnableCommand } from "../../lib/chat-interactions";
import { encodeUtf8ToBase64, getDesktopClient } from "../../lib/client";
import { resolveEffectiveProjectDefault } from "../../lib/model-identity";
import { sanitizeUserFacingError } from "../../lib/sanitize-notice";
import { resolveEffectiveDefaultPermissionMode } from "../../lib/permission-defaults";
import { resolveSessionMode } from "../../lib/session-order";
import { createSidebarWorkspaceFilter, isInternalCompanionWorkspacePath } from "../../lib/sidebar-projects";
import { isSwarmWorkerSession } from "../../lib/swarm-sessions";
import { normalizeMcpAppResource } from "../../lib/mcp-apps/validate";
import {
  collectOpenSessionIds,
  collectPanes,
  containsPane,
  insertPane,
  pruneInvalidSessionPanes,
  removePane as removeSplitLayoutPane
} from "../../lib/split-layout";
import { persistMinimizedPanes, persistPaneLayout } from "./layout-slice";
import {
  persistLastSessionState,
  pickStartupChatSession,
  pickStartupWorkspaceSession
} from "./last-session-state";
import { emptyWorkspaceScopedCaches, mergeServerSessionsWithLocal } from "./session-helpers";
import { syncSessionReviewComments } from "./session/review-comments-actions";
import {
  isSameOrSubClientPath,
  makeLocalId,
  normalizeClientPath,
  storeEpochs,
  type DesktopSliceCreator,
  type TerminalTabItem,
  type WorkspaceSlice
} from "./types";

const MAX_TERMINAL_RECENT_OUTPUT = 12_000;
export const MAX_SAVED_EDITOR_WORKSPACES = 12;

function isWorkspaceScopedAttachment(att: ComposerAttachment): boolean {
  return att.kind === "quote" || att.kind === "mention";
}

function stripAnsi(input: string): string {
  return input
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "");
}

// 记录 PTY 尚未返回前就已被用户关闭的终端 Tab ID，避免异步 spawn 完成后泄露孤儿 PTY 进程
const pendingClosedTerminalIds = new Set<string>();

// 按规范化 cwd 互斥串行化 Hunk 级 Git 写入（stage/unstage/discard），防止双击竞态触发 .git/index.lock 或过期索引错位
const activeGitHunkOpsByCwd = new Set<string>();

/** 创建工作区、文件树/编辑器、Git、Worktree、终端与 Preview 状态 Slice */
export const createWorkspaceSlice: DesktopSliceCreator<WorkspaceSlice> = (set, get) => {
  // 按规范化工作区路径保存未落盘草稿，切换工作区再切回时不静默丢失编辑状态
  const savedEditorByWorkspace = new Map<
    string,
    {
      editorDrafts: Record<string, string>;
      editorDirty: Record<string, boolean>;
      editorBaseHashes: Record<string, string>;
      editorConflicts: Record<string, boolean>;
      activeEditorPath: string | null;
    }
  >();

  return {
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
  activeEditorAbsPath: null,
  activeEditorTargetLine: null,
  activeEditorJumpEpoch: 0,
  editorDrafts: {},
  editorDirty: {},
  editorBaseHashes: {},
  editorConflicts: {},
  editorSaving: false,
  editorLoadError: null,
  editorLoadErrorKind: null,

  previewState: null,
  activePreviewMcpApp: null,

  terminalTabs: [],
  activeTerminalTabId: null,
  pendingTerminalCommand: null,

  switchWorkspace: async (nextCwd) => {
    const trimmed = nextCwd.trim();
    if (!trimmed) return;
    const epoch = ++storeEpochs.workspace;
    storeEpochs.workspaceRefresh += 1;
    storeEpochs.gitRefresh += 1;
    storeEpochs.fileTreeRefresh += 1;
    storeEpochs.governanceRefresh += 1;
    storeEpochs.sessionSelect += 1;

    const prevState = get();
    const hasTextDraft = Boolean((prevState.composerDraft ?? "").trim());
    const remainingUnsignedAttachments = !prevState.activeSessionId
      ? hasTextDraft
        ? (prevState.composerAttachments ?? []).filter((att) => !isWorkspaceScopedAttachment(att))
        : []
      : [];
    // Selecting a project for an unsent first prompt must not load an old chat over it.
    const keepDraft = !prevState.activeSessionId && prevState.topMode === "code" &&
      Boolean(hasTextDraft || remainingUnsignedAttachments.length > 0);
    const prevNorm = normalizeClientPath(prevState.cwd);
    const nextNorm = normalizeClientPath(trimmed);
    const isProjectChanged = nextNorm !== prevNorm;
    const preserveChatSession = prevState.topMode === "chat";
    if (isProjectChanged && prevNorm) {
      const dirtyPaths = Object.keys(prevState.editorDirty).filter(
        (relPath) =>
          Boolean(prevState.editorDirty[relPath]) && typeof prevState.editorDrafts[relPath] === "string"
      );
      if (dirtyPaths.length > 0) {
        const nextDrafts: Record<string, string> = {};
        const nextDirty: Record<string, boolean> = {};
        const nextBaseHashes: Record<string, string> = {};
        const nextConflicts: Record<string, boolean> = {};
        for (const relPath of dirtyPaths) {
          nextDrafts[relPath] = prevState.editorDrafts[relPath];
          nextDirty[relPath] = true;
          if (prevState.editorBaseHashes[relPath] !== undefined) {
            nextBaseHashes[relPath] = prevState.editorBaseHashes[relPath];
          }
          if (prevState.editorConflicts[relPath]) {
            nextConflicts[relPath] = true;
          }
        }
        savedEditorByWorkspace.delete(prevNorm);
        savedEditorByWorkspace.set(prevNorm, {
          editorDrafts: nextDrafts,
          editorDirty: nextDirty,
          editorBaseHashes: nextBaseHashes,
          editorConflicts: nextConflicts,
          activeEditorPath: prevState.activeEditorPath
        });
        while (savedEditorByWorkspace.size > MAX_SAVED_EDITOR_WORKSPACES) {
          const oldestWorkspace = savedEditorByWorkspace.keys().next().value;
          if (oldestWorkspace === undefined) break;
          savedEditorByWorkspace.delete(oldestWorkspace);
        }
      } else {
        savedEditorByWorkspace.delete(prevNorm);
      }
    }
    const restoredEditor = isProjectChanged && nextNorm ? savedEditorByWorkspace.get(nextNorm) : undefined;
    if (restoredEditor) {
      savedEditorByWorkspace.delete(nextNorm);
    }

    const prevRecent = prevState.recentWorkspaces.filter(
      (p) => normalizeClientPath(p) !== nextNorm
    );
    const allSessions = prevState.sessions ?? [];
    let nextPaneLayout = prevState.paneLayout;
    if (isProjectChanged && allSessions.length > 0 && prevState.paneLayout) {
      const validIds = new Set(
        allSessions.filter((s) => !s.cwd || isSameOrSubClientPath(trimmed, s.cwd)).map((s) => s.id)
      );
      nextPaneLayout = pruneInvalidSessionPanes(prevState.paneLayout, validIds);
      if (nextPaneLayout !== prevState.paneLayout) {
        persistPaneLayout(nextPaneLayout);
      }
    }
    const nextOpenPanes =
      nextPaneLayout !== prevState.paneLayout ? collectPanes(nextPaneLayout) : prevState.openPanes;
    const remainingSplitIds =
      nextPaneLayout !== prevState.paneLayout ? collectOpenSessionIds(nextPaneLayout) : null;

    // 切换不同项目时立即清空旧项目瞬态缓存与活跃会话指针（同时无损恢复目标工作区暂存脏草稿）
    set({
      cwd: trimmed,
      permissionNotice: null,
      ...(isProjectChanged
        ? {
            ...emptyWorkspaceScopedCaches(),
            ...(restoredEditor
              ? {
                  editorDrafts: restoredEditor.editorDrafts,
                  editorDirty: restoredEditor.editorDirty,
                  editorBaseHashes: restoredEditor.editorBaseHashes,
                  editorConflicts: restoredEditor.editorConflicts,
                  activeEditorPath: restoredEditor.activeEditorPath
                }
              : {}),
            ...(nextPaneLayout !== prevState.paneLayout
              ? {
                  paneLayout: nextPaneLayout,
                  openPanes: nextOpenPanes,
                  maximizedPane:
                    prevState.maximizedPane && !nextOpenPanes.includes(prevState.maximizedPane)
                      ? null
                      : prevState.maximizedPane,
                  splitSessionId:
                    remainingSplitIds &&
                    prevState.splitSessionId &&
                    !remainingSplitIds.includes(prevState.splitSessionId)
                      ? remainingSplitIds[0] ?? null
                      : prevState.splitSessionId
                }
              : {}),
            ...(!preserveChatSession
              ? prevState.activeSessionId
                ? {
                    composerDraftsBySession: {
                      ...prevState.composerDraftsBySession,
                      [prevState.activeSessionId]: prevState.composerDraft
                    },
                    composerAttachmentsBySession: {
                      ...prevState.composerAttachmentsBySession,
                      [prevState.activeSessionId]: prevState.composerAttachments
                    },
                    reviewCommentsBySession: syncSessionReviewComments(
                      prevState.reviewCommentsBySession,
                      prevState.activeSessionId,
                      prevState.reviewComments
                    ),
                    composerDraft: "",
                    composerAttachments: []
                  }
                : remainingUnsignedAttachments.length !== (prevState.composerAttachments?.length ?? 0)
                  ? { composerAttachments: remainingUnsignedAttachments }
                  : {}
              : {}),
            ...(!preserveChatSession
              ? {
                  activeSessionId: null,
                  activeSessionPath: null,
                  activeSessionCwd: trimmed
                }
              : {})
          }
        : {
            previewFile: null,
            activeEditorPath: null,
            editorLoadError: null
          }),
      recentWorkspaces: [trimmed, ...prevRecent]
        .filter(createSidebarWorkspaceFilter(prevState.registeredProjects, prevState.worktrees)).slice(0, 8)
    });
    persistLastSessionState({
      cwd: trimmed,
      ...(isProjectChanged && !preserveChatSession ? { activeSessionId: null } : {})
    });

    if (restoredEditor?.activeEditorPath) {
      const restoreRelPath = restoredEditor.activeEditorPath;
      void getDesktopClient()
        .fsRead({ root: trimmed, relPath: restoreRelPath, maxBytes: 512 * 1024 })
        .then((file) => {
          if (storeEpochs.workspace !== epoch || normalizeClientPath(get().cwd) !== nextNorm) return;
          set({ previewFile: file });
        })
        .catch(() => undefined);
    }

    await getDesktopClient()
      .switchWorkspace?.({ cwd: trimmed })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err ?? "");
        console.warn(`[workspace] switchWorkspace failed for ${trimmed}:`, msg);
        if (storeEpochs.workspace === epoch && msg) {
          set({ permissionNotice: msg });
        }
      });
    if (storeEpochs.workspace !== epoch) return;

    const [projCfg] = await Promise.all([
      getDesktopClient()
        .projectConfigGet({ projectPath: trimmed })
        .catch(() => null),
      get().refreshModels(),
      get().refreshProjects()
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

    await get().refreshWorkspace(trimmed, { keepDraft });
  },

  pickWorkspaceDirectory: async () => {
    const api = getDesktopClient();
    const chosen = await api.pickDirectory();
    if (chosen) {
      await get().addProject(chosen, undefined, { switchToProject: true });
    }
  },

  refreshWorkspace: async (targetCwd, options) => {
    const cwd = targetCwd ?? get().cwd;
    if (!cwd) return;
    const epoch = storeEpochs.workspace;
    const workspaceRefreshEpoch = ++storeEpochs.workspaceRefresh;
    const initialSessionSelectEpoch = storeEpochs.sessionSelect;
    const sessionsEpoch = ++storeEpochs.sessionsRefresh;
    const api = getDesktopClient();

    set({ treeLoading: true });
    const gitRefreshPromise = get().refreshGit(cwd);
    await Promise.all([
      gitRefreshPromise,
      get().refreshFileTree(cwd),
      api
        .sessionsList()
        .then(async (sessions) => {
          if (
            storeEpochs.workspace !== epoch ||
            storeEpochs.workspaceRefresh !== workspaceRefreshEpoch ||
            normalizeClientPath(get().cwd) !== normalizeClientPath(cwd)
          ) {
            return;
          }
          const allSessions = Array.isArray(sessions) ? sessions : [];
          // 仅当本轮 sessionsList 仍为最新会话列表世代，或更新世代尚未落盘任何列表且本轮非空时写入 state.sessions：
          // - 防止过期响应覆盖已落盘的新列表 / 新建 / 删除结果；
          // - 同时避免更新世代失败（如并发 refreshSessions 报错或 agent_end 返回空）导致 activeSessionId 已恢复但 state.sessions 仍为空的脑裂；
          // - 自动归档仅在严格最新世代执行，且绝不因 sessionsRefresh 递增而中断启动会话恢复。
          const isLatestSessionsEpoch = storeEpochs.sessionsRefresh === sessionsEpoch;
          const canApplyFallbackList =
            storeEpochs.sessionsRefreshApplied < sessionsEpoch && allSessions.length > 0;
          if (isLatestSessionsEpoch || canApplyFallbackList) {
            storeEpochs.sessionsRefreshApplied = Math.max(
              storeEpochs.sessionsRefreshApplied,
              sessionsEpoch
            );
            set((state) => ({ sessions: mergeServerSessionsWithLocal(allSessions, state) }));

            if (isLatestSessionsEpoch) {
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
            }
          }

          // 等待 git worktrees 刷新完成，避免 switchWorkspace 清空 worktrees 后的竞态误过滤
          await gitRefreshPromise;
          if (
            storeEpochs.workspace !== epoch ||
            storeEpochs.workspaceRefresh !== workspaceRefreshEpoch ||
            storeEpochs.sessionSelect !== initialSessionSelectEpoch ||
            normalizeClientPath(get().cwd) !== normalizeClientPath(cwd)
          ) {
            return;
          }

          const latestStoreSessions = get().sessions;
          const effectiveSessions =
            storeEpochs.sessionsRefreshApplied >= sessionsEpoch
              ? latestStoreSessions
              : allSessions.length > 0
                ? allSessions
                : latestStoreSessions;

          // 过滤属于当前工作区（精确匹配、canonicalPath 别名或子目录 Worktree）的未归档主会话，排除 Swarm 与 Companion 队友内部会话
          const latestMetaMap = get().sessionMeta;
          const registeredProjects = get().registeredProjects;
          const isVisible = createSidebarWorkspaceFilter(registeredProjects, get().worktrees);
          const normCwd = normalizeClientPath(cwd);
          const matchedProject = registeredProjects.find(
            (p) =>
              normalizeClientPath(p.path) === normCwd ||
              (p.canonicalPath ? normalizeClientPath(p.canonicalPath) === normCwd : false)
          );
          const matchesTargetWorkspace = (sessionCwd: string): boolean =>
            isSameOrSubClientPath(cwd, sessionCwd) ||
            Boolean(matchedProject?.path && isSameOrSubClientPath(matchedProject.path, sessionCwd)) ||
            Boolean(
              matchedProject?.canonicalPath &&
                isSameOrSubClientPath(matchedProject.canonicalPath, sessionCwd)
            );
          const workspaceSessions = effectiveSessions.filter(
            (s) =>
              isVisible(s.cwd) &&
              resolveSessionMode(s.id, latestMetaMap) === "code" &&
              matchesTargetWorkspace(s.cwd) &&
              !latestMetaMap[s.id]?.archived &&
              !isSwarmWorkerSession(s) &&
              !isInternalCompanionWorkspacePath(s.cwd)
          );
          const currentActive = get().activeSessionId;
          const currentActiveSession = currentActive
            ? effectiveSessions.find((s) => s.id === currentActive)
            : undefined;
          const activeValidInWorkspace = Boolean(
            currentActiveSession && matchesTargetWorkspace(currentActiveSession.cwd)
          );

          if (get().topMode !== "chat" && !activeValidInWorkspace && !options?.keepDraft) {
            const targetSession = pickStartupWorkspaceSession({
              workspaceSessions,
              preferredSessionIds: [
                options?.preferredSessionId,
                get().lastActiveSessionByMode.code
              ]
            });
            if (targetSession) {
              await get().selectSession(targetSession, { keepWorkspace: true });
            } else if (currentActive !== null) {
              set((state) => ({
                activeSessionId: null,
                activeSessionPath: null,
                activeSessionCwd: cwd,
                composerDraft: "",
                composerAttachments: [],
                reviewComments: [],
                composerDraftsBySession: {
                  ...state.composerDraftsBySession,
                  [currentActive]: state.composerDraft
                },
                composerAttachmentsBySession: {
                  ...state.composerAttachmentsBySession,
                  [currentActive]: state.composerAttachments
                },
                reviewCommentsBySession: syncSessionReviewComments(
                  state.reviewCommentsBySession,
                  currentActive,
                  state.reviewComments
                )
              }));
            }
          } else if (
            get().topMode === "chat" &&
            options?.restoreSavedSession &&
            !currentActive
          ) {
            const chatTarget = pickStartupChatSession({
              allSessions: effectiveSessions,
              sessionMeta: latestMetaMap,
              preferredSessionIds: [
                options.preferredSessionId,
                get().lastActiveSessionByMode.chat
              ]
            });
            if (chatTarget) {
              await get().selectSession(chatTarget, { keepWorkspace: true });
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
    const gitStatus = await api.gitStatus({ cwd }).catch(() => null);
    const [gitDiff, worktrees] = gitStatus?.isRepo === false ? [null, []] : await Promise.all([
      api.gitDiff({ cwd }).catch(() => null),
      api.gitWorktrees({ cwd }).catch(() => [] as GitWorktreeInfo[])
    ]);
    if (
      storeEpochs.workspace !== wEpoch ||
      storeEpochs.gitRefresh !== gEpoch ||
      normalizeClientPath(get().cwd) !== normalizeClientPath(cwd)
    ) {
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
        normalizeClientPath(get().cwd) !== normalizeClientPath(cwd)
      ) {
        return;
      }
      set({ fileTree, treeLoading: false });
    } catch (err) {
      if (storeEpochs.workspace !== wEpoch || storeEpochs.fileTreeRefresh !== fEpoch) return;
      console.warn(
        `[workspace] refreshFileTree failed for ${cwd}:`,
        err instanceof Error ? err.message : String(err ?? "")
      );
      set({ treeLoading: false });
    }
  },

  openFilePreview: async (relPath) => {
    await get().openFileEditor(relPath);
  },

  openFileEditor: async (relPath, opts) => {
    const activePaNode = get().paActiveNodeId;
    if (activePaNode && activePaNode !== "local" && relPath) {
      const explicitAbs = opts?.absPath?.trim() || "";
      const targetPath =
        explicitAbs && (relPath.startsWith("..") || relPath === explicitAbs)
          ? explicitAbs
          : relPath;
      await get().paOpenRemoteFile(activePaNode, targetPath, { line: opts?.line });
      return;
    }
    const cwd = get().cwd;
    const explicitAbs = opts?.absPath?.trim() || "";
    const targetLine =
      typeof opts?.line === "number" && Number.isFinite(opts.line) && opts.line > 0
        ? Math.floor(opts.line)
        : null;
    if ((!cwd && !explicitAbs) || !relPath) return;
    const wEpoch = storeEpochs.workspace;
    const openEpoch = ++storeEpochs.fileOpen;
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
      activeEditorAbsPath: explicitAbs || null,
      activeEditorTargetLine: targetLine,
      activeEditorJumpEpoch: (get().activeEditorJumpEpoch || 0) + 1,
      editorLoadError: null,
      editorLoadErrorKind: null
    });

    try {
      const previewFile = await api.fsRead({
        root: cwd || "",
        relPath,
        ...(explicitAbs ? { absPath: explicitAbs } : {}),
        maxBytes: 512 * 1024
      });
      if (
        storeEpochs.fileOpen !== openEpoch ||
        storeEpochs.workspace !== wEpoch ||
        normalizeClientPath(get().cwd) !== normalizeClientPath(cwd)
      ) {
        return;
      }
      set((state) => {
        const keepDirty = !opts?.discardDirty && Boolean(state.editorDirty[previewFile.relPath]);
        if (keepDirty) {
          return {
            previewFile,
            previewFileLoading: false,
            editorLoadError: null,
            editorLoadErrorKind: null,
            activeEditorPath: previewFile.relPath,
            activeEditorAbsPath: previewFile.absPath || explicitAbs || null,
            editorDrafts: state.editorDrafts
          };
        }
        const nextHashes = { ...state.editorBaseHashes };
        if (previewFile.contentHash) nextHashes[previewFile.relPath] = previewFile.contentHash;
        else delete nextHashes[previewFile.relPath];
        const nextConflicts = { ...state.editorConflicts };
        delete nextConflicts[previewFile.relPath];
        return {
          previewFile,
          previewFileLoading: false,
          editorLoadError: null,
          editorLoadErrorKind: null,
          activeEditorPath: previewFile.relPath,
          activeEditorAbsPath: previewFile.absPath || explicitAbs || null,
          editorDrafts: {
            ...state.editorDrafts,
            [previewFile.relPath]: previewFile.content
          },
          editorDirty: {
            ...state.editorDirty,
            [previewFile.relPath]: false
          },
          editorBaseHashes: nextHashes,
          editorConflicts: nextConflicts
        };
      });
    } catch (err) {
      if (storeEpochs.fileOpen === openEpoch && storeEpochs.workspace === wEpoch) {
        const rawMsg = err instanceof Error ? err.message : String(err);
        const errorKind: "not_found" | "unauthorized" | "generic" =
          /EXTERNAL_PATH_UNAUTHORIZED|outside authorized|path escapes/i.test(rawMsg)
            ? "unauthorized"
            : /FILE_NOT_FOUND|ENOENT|os error 2|no such file|not found/i.test(rawMsg)
              ? "not_found"
              : "generic";
        const sanitized = sanitizeUserFacingError(rawMsg, rawMsg);
        const displayError =
          sanitized.replace(/^(?:EXTERNAL_PATH_UNAUTHORIZED|FILE_NOT_FOUND):\s*/i, "").trim() ||
          sanitized;
        set({
          previewFileLoading: false,
          previewFile: null,
          editorLoadError: displayError,
          editorLoadErrorKind: errorKind
        });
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

  saveFileEditor: async (relPath, opts) => {
    const cwd = get().cwd;
    if (get().editorSaving) return false;
    const preview = get().previewFile;
    if (preview && preview.relPath === relPath && preview.readOnlyExternal) {
      return false;
    }
    const content = get().editorDrafts[relPath];
    if (!cwd || !relPath || typeof content !== "string") return false;
    const expectedHash = opts?.force ? undefined : get().editorBaseHashes[relPath];
    const wEpoch = storeEpochs.workspace;
    const api = getDesktopClient();
    set({ editorSaving: true });
    try {
      const writeRes = await api.fsWrite({
        root: cwd,
        relPath,
        content,
        ...(expectedHash ? { expectedHash } : {})
      });
      if (
        storeEpochs.workspace !== wEpoch ||
        normalizeClientPath(get().cwd) !== normalizeClientPath(cwd)
      ) {
        set({ editorSaving: false });
        return false;
      }
      set((state) => {
        const unchangedDuringWrite = state.editorDrafts[relPath] === content;
        const nextHashes = { ...state.editorBaseHashes };
        if (writeRes?.contentHash) {
          nextHashes[relPath] = writeRes.contentHash;
        }
        const nextConflicts = { ...state.editorConflicts };
        delete nextConflicts[relPath];
        return {
          editorSaving: false,
          editorBaseHashes: nextHashes,
          editorConflicts: nextConflicts,
          editorDirty: unchangedDuringWrite
            ? {
                ...state.editorDirty,
                [relPath]: false
              }
            : state.editorDirty,
          previewFile:
            state.previewFile && state.previewFile.relPath === relPath
              ? {
                  ...state.previewFile,
                  content,
                  ...(writeRes?.contentHash ? { contentHash: writeRes.contentHash } : {})
                }
              : state.previewFile
        };
      });
      void get().refreshGit(cwd);
      return true;
    } catch (err) {
      if (storeEpochs.workspace === wEpoch) {
        const rawMsg = err instanceof Error ? err.message : String(err);
        const isConflict = /FS_CONFLICT/i.test(rawMsg);
        set((state) => ({
          editorSaving: false,
          permissionNotice: rawMsg,
          ...(isConflict
            ? { editorConflicts: { ...state.editorConflicts, [relPath]: true } }
            : {})
        }));
      } else {
        set({ editorSaving: false });
      }
      return false;
    }
  },

  discardGitFile: async (filePath) => {
    const cwd = get().cwd;
    if (!cwd) return;
    const wEpoch = storeEpochs.workspace;
    const api = getDesktopClient();
    await api.gitDiscard({ cwd, filePath });
    if (
      storeEpochs.workspace !== wEpoch ||
      normalizeClientPath(get().cwd) !== normalizeClientPath(cwd)
    ) {
      return;
    }

    const normTarget = filePath.replace(/\\/g, "/");
    set((state) => {
      const nextDrafts = { ...state.editorDrafts };
      const nextDirty = { ...state.editorDirty };
      const nextHashes = { ...state.editorBaseHashes };
      const nextConflicts = { ...state.editorConflicts };
      for (const k of Object.keys(nextDrafts)) {
        if (k.replace(/\\/g, "/") === normTarget) delete nextDrafts[k];
      }
      for (const k of Object.keys(nextDirty)) {
        if (k.replace(/\\/g, "/") === normTarget) delete nextDirty[k];
      }
      for (const k of Object.keys(nextHashes)) {
        if (k.replace(/\\/g, "/") === normTarget) delete nextHashes[k];
      }
      for (const k of Object.keys(nextConflicts)) {
        if (k.replace(/\\/g, "/") === normTarget) delete nextConflicts[k];
      }
      const previewMatches = state.previewFile?.relPath.replace(/\\/g, "/") === normTarget;
      return {
        editorDrafts: nextDrafts,
        editorDirty: nextDirty,
        editorBaseHashes: nextHashes,
        editorConflicts: nextConflicts,
        ...(previewMatches ? { previewFile: null } : {})
      };
    });

    await get().refreshGit(cwd);
    if (
      storeEpochs.workspace !== wEpoch ||
      normalizeClientPath(get().cwd) !== normalizeClientPath(cwd)
    ) {
      return;
    }

    const activePath = get().activeEditorPath;
    if (activePath && activePath.replace(/\\/g, "/") === normTarget) {
      try {
        const refreshed = await api.fsRead({ root: cwd, relPath: activePath, maxBytes: 512 * 1024 });
        if (
          storeEpochs.workspace === wEpoch &&
          normalizeClientPath(get().cwd) === normalizeClientPath(cwd)
        ) {
          set((state) => {
            if (state.editorDirty[refreshed.relPath]) {
              return { previewFile: refreshed, editorLoadError: null };
            }
            const nextHashes = { ...state.editorBaseHashes };
            if (refreshed.contentHash) nextHashes[refreshed.relPath] = refreshed.contentHash;
            else delete nextHashes[refreshed.relPath];
            const nextConflicts = { ...state.editorConflicts };
            delete nextConflicts[refreshed.relPath];
            return {
              previewFile: refreshed,
              editorLoadError: null,
              editorBaseHashes: nextHashes,
              editorConflicts: nextConflicts,
              editorDrafts: {
                ...state.editorDrafts,
                [refreshed.relPath]: refreshed.content
              }
            };
          });
        }
      } catch {
        // 文件为未跟踪新文件，丢弃后磁盘已不存在，清空激活编辑器路径避免渲染幽灵空内容
        if (
          storeEpochs.workspace === wEpoch &&
          normalizeClientPath(get().cwd) === normalizeClientPath(cwd) &&
          get().activeEditorPath === activePath
        ) {
          set({ activeEditorPath: null, previewFile: null, editorLoadError: null });
        }
      }
    }
  },

  discardGitHunk: async (params) => {
    const cwd = get().cwd;
    if (!cwd) return;
    const normCwd = normalizeClientPath(cwd);
    if (activeGitHunkOpsByCwd.has(normCwd)) {
      throw new Error("Another Git hunk operation is already in progress");
    }
    const wEpoch = storeEpochs.workspace;
    const api = getDesktopClient();
    activeGitHunkOpsByCwd.add(normCwd);
    try {
      await api.gitDiscardHunk({
        cwd,
        filePath: params.filePath,
        hunkIndex: params.hunkIndex,
        oldStart: params.oldStart,
        newStart: params.newStart,
        staged: params.staged
      });
    } finally {
      activeGitHunkOpsByCwd.delete(normCwd);
    }
    if (storeEpochs.workspace !== wEpoch || normalizeClientPath(get().cwd) !== normCwd) return;
    await get().refreshGit(cwd);
    if (storeEpochs.workspace !== wEpoch || normalizeClientPath(get().cwd) !== normCwd) return;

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
        if (storeEpochs.workspace === wEpoch && normalizeClientPath(get().cwd) === normCwd) {
          set((state) => {
            if (state.editorDirty[refreshed.relPath]) {
              return { previewFile: refreshed };
            }
            const nextHashes = { ...state.editorBaseHashes };
            if (refreshed.contentHash) nextHashes[refreshed.relPath] = refreshed.contentHash;
            else delete nextHashes[refreshed.relPath];
            const nextConflicts = { ...state.editorConflicts };
            delete nextConflicts[refreshed.relPath];
            return {
              previewFile: refreshed,
              editorBaseHashes: nextHashes,
              editorConflicts: nextConflicts,
              editorDrafts: {
                ...state.editorDrafts,
                [refreshed.relPath]: refreshed.content
              }
            };
          });
        }
      } catch {
        // catch-ok: 编辑器磁盘保存已成功，后台预览刷新失败不回滚主操作
      }
    }
  },

  stageGitHunk: async (params) => {
    const cwd = get().cwd;
    if (!cwd) {
      throw new Error("No active workspace for Git hunk operation");
    }
    const normCwd = normalizeClientPath(cwd);
    if (activeGitHunkOpsByCwd.has(normCwd)) {
      throw new Error("Another Git hunk operation is already in progress");
    }
    const wEpoch = storeEpochs.workspace;
    const api = getDesktopClient();
    if (typeof api.gitStageHunk !== "function") {
      throw new Error("gitStageHunk RPC is unavailable");
    }
    activeGitHunkOpsByCwd.add(normCwd);
    try {
      await api.gitStageHunk({
        cwd,
        filePath: params.filePath,
        hunkIndex: params.hunkIndex,
        oldStart: params.oldStart,
        newStart: params.newStart,
        staged: Boolean(params.staged)
      });
    } catch (err) {
      throw err instanceof Error ? err : new Error(String(err));
    } finally {
      activeGitHunkOpsByCwd.delete(normCwd);
    }
    if (storeEpochs.workspace !== wEpoch || normalizeClientPath(get().cwd) !== normCwd) return;
    await get().refreshGit(cwd);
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
    const wEpoch = storeEpochs.workspace;
    const previewState = await getDesktopClient().previewStart({ cwd, scriptName });
    if (
      storeEpochs.workspace !== wEpoch ||
      normalizeClientPath(get().cwd) !== normalizeClientPath(cwd)
    ) {
      return;
    }
    set({ previewState });
  },

  stopPreview: async () => {
    const cwd = get().cwd;
    if (!cwd) return;
    const wEpoch = storeEpochs.workspace;
    const previewState = await getDesktopClient().previewStop({ cwd });
    if (
      storeEpochs.workspace !== wEpoch ||
      normalizeClientPath(get().cwd) !== normalizeClientPath(cwd)
    ) {
      return;
    }
    set({ previewState });
  },

  openPreviewTarget: async (target, opts) => {
    const activePaNode = get().paActiveNodeId;
    if (activePaNode && activePaNode !== "local") {
      const cleanTarget = target.trim();
      if (cleanTarget) {
        await get().paOpenRemoteFile(activePaNode, cleanTarget);
      }
      return null;
    }
    const cwd = get().cwd;
    const trimmed = target.trim();
    if (!cwd || !trimmed) return null;
    const wEpoch = storeEpochs.workspace;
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
    if (
      storeEpochs.workspace !== wEpoch ||
      normalizeClientPath(get().cwd) !== normalizeClientPath(cwd)
    ) {
      return null;
    }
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
      activePreviewMcpApp: normalizedResource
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
      recentOutput: "",
      outputCursor: 0,
      restartEpoch: 0
    };
    set((state) => {
      const nextLayout = containsPane(state.paneLayout, "terminal")
        ? state.paneLayout
        : insertPane(state.paneLayout, "terminal");
      if (nextLayout !== state.paneLayout) {
        persistPaneLayout(nextLayout);
      }
      const nextMinimized = state.minimizedPanes.filter((p) => p !== "terminal");
      if (nextMinimized.length !== state.minimizedPanes.length) {
        persistMinimizedPanes(nextMinimized);
      }
      return {
        paneLayout: nextLayout,
        openPanes: collectPanes(nextLayout),
        minimizedPanes: nextMinimized,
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
      const nextMinimized =
        remaining.length === 0
          ? state.minimizedPanes.filter((p) => p !== "terminal")
          : state.minimizedPanes;
      if (nextMinimized.length !== state.minimizedPanes.length) {
        persistMinimizedPanes(nextMinimized);
      }
      return {
        terminalTabs: remaining,
        activeTerminalTabId: nextActive,
        paneLayout: nextLayout,
        openPanes: collectPanes(nextLayout),
        minimizedPanes: nextMinimized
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
        t.id === tabId
          ? {
              ...t,
              ptyId: null,
              status: "connecting",
              exitCode: null,
              restartEpoch: (t.restartEpoch ?? 0) + 1
            }
          : t
      )
    }));
  },

  setActiveTerminalTab: (activeTerminalTabId) => set({ activeTerminalTabId }),

  setTerminalTabPty: (tabId, ptyId, title, expectedRestartEpoch) => {
    const existing = get().terminalTabs.find((t) => t.id === tabId);
    const epochMismatch =
      expectedRestartEpoch !== undefined &&
      existing !== undefined &&
      (existing.restartEpoch ?? 0) !== expectedRestartEpoch;
    if (pendingClosedTerminalIds.delete(tabId) || !existing || epochMismatch) {
      void getDesktopClient().ptyKill?.({ id: ptyId }).catch(() => undefined);
      return false;
    }
    set((state) => ({
      terminalTabs: state.terminalTabs.map((t) =>
        t.id === tabId ? { ...t, ptyId, title: title ?? t.title, status: "ready" } : t
      )
    }));
    return true;
  },

  markTerminalTabExited: (ptyId, exitCode) => {
    set((state) => {
      if (!state.terminalTabs.some((t) => t.ptyId === ptyId && (t.status !== "exited" || t.exitCode !== exitCode))) {
        return state;
      }
      return {
        terminalTabs: state.terminalTabs.map((t) =>
          t.ptyId === ptyId ? { ...t, status: "exited", exitCode } : t
        )
      };
    });
  },

  markTerminalTabFailed: (tabId) => {
    set((state) => ({
      terminalTabs: state.terminalTabs.map((t) =>
        t.id === tabId && !t.ptyId ? { ...t, status: "exited", exitCode: null } : t
      )
    }));
  },

  appendTerminalOutput: (ptyId, chunk) => {
    const clean = stripAnsi(chunk);
    if (!clean) return;
    set((state) => ({
      terminalTabs: state.terminalTabs.map((t) => {
        if (t.ptyId !== ptyId) return t;
        const prevCursor = t.outputCursor ?? t.recentOutput.length;
        const nextCursor = prevCursor + clean.length;
        const combined = `${t.recentOutput}${clean}`;
        const sliced =
          combined.length > MAX_TERMINAL_RECENT_OUTPUT
            ? combined.slice(combined.length - MAX_TERMINAL_RECENT_OUTPUT)
            : combined;
        return { ...t, recentOutput: sliced, outputCursor: nextCursor };
      })
    }));
  },

  runCommandInTerminal: (rawCommand) => {
    const cmd = sanitizeRunnableCommand(rawCommand);
    if (!cmd) return;
    const initState = get();
    if (initState.sidebarView !== "sessions") {
      initState.setSidebarView?.("sessions");
    }
    if (initState.topMode !== "code") {
      initState.setTopMode?.("code");
    }
    initState.openPane?.("terminal");
    const latest = get();
    const activeTab =
      latest.terminalTabs.find((t) => t.id === latest.activeTerminalTabId) ??
      latest.terminalTabs[0];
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
    if (activeTab?.status === "exited") {
      const readyTab = latest.terminalTabs.find((t) => t.ptyId && t.status === "ready");
      if (readyTab?.ptyId) {
        set({ activeTerminalTabId: readyTab.id, pendingTerminalCommand: null });
        void getDesktopClient()
          .ptyWrite({
            id: readyTab.ptyId,
            dataBase64: encodeUtf8ToBase64(`${cmd}\r`)
          })
          .catch(() => undefined);
        return;
      }
      set({ pendingTerminalCommand: cmd });
      void latest.restartTerminalTab?.(activeTab.id);
      return;
    }
    set({ pendingTerminalCommand: cmd });
    if (latest.terminalTabs.length === 0) {
      latest.addTerminalTab();
    }
  },

  consumePendingTerminalCommand: () => {
    const cmd = get().pendingTerminalCommand;
    if (cmd) {
      set({ pendingTerminalCommand: null });
    }
    return cmd;
  }
  };
};
