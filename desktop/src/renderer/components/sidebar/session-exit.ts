import type { DesktopSessionInfo, GitWorktreeInfo } from "@shared/protocol";
import { getDesktopClient } from "../../lib/client";
import {
  findMainWorktree,
  findSessionWorktree,
  normalizeWorktreePath,
  resolveWorktreeExitPlan,
  type WorktreeExitAction
} from "../../lib/worktree-exit";
import { useDesktopStore } from "../../store/useDesktopStore";

/** 执行归档或永久删除会话。 */
export async function executeSessionExitAction(
  action: WorktreeExitAction,
  sessionId: string
): Promise<void> {
  const store = useDesktopStore.getState();
  if (action === "archive") {
    await store.archiveSession(sessionId, true);
  } else {
    await store.deleteSession(sessionId);
  }
}

/** 在释放活跃工作区占用后移除隔离 Git Worktree。 */
export async function removeSessionWorktree(
  sessionCwd: string,
  wt: GitWorktreeInfo,
  allWorktrees: readonly GitWorktreeInfo[],
  force: boolean
): Promise<void> {
  const store = useDesktopStore.getState();
  const mainWt = findMainWorktree(allWorktrees);
  const anyMainWt = allWorktrees.find((w) => w.isMain) ?? null;
  const normWt = normalizeWorktreePath(wt.path);
  const normStoreCwd = normalizeWorktreePath(store.cwd);
  // 若当前活跃工作区正是即将移除的 Worktree，先切回主工作树避免 Windows 目录句柄占用
  if (normStoreCwd === normWt && mainWt && normalizeWorktreePath(mainWt.path) !== normWt) {
    await store.switchWorkspace(mainWt.path);
    await store.removeWorktree(wt.path, force);
    return;
  }
  if (
    normStoreCwd !== normWt &&
    allWorktrees.some((w) => normalizeWorktreePath(w.path) === normStoreCwd)
  ) {
    await store.removeWorktree(wt.path, force);
    return;
  }
  await getDesktopClient().gitWorktreeRemove({
    cwd: mainWt?.path ?? anyMainWt?.path ?? sessionCwd,
    worktreePath: wt.path,
    force
  });
}

/** 处理带隔离 Worktree 预检的会话归档或删除流程。 */
export async function performSessionExitFlow(params: {
  action: WorktreeExitAction;
  session: DesktopSessionInfo;
  onPromptDirty: (prompt: {
    action: WorktreeExitAction;
    session: DesktopSessionInfo;
    worktree: GitWorktreeInfo;
    worktrees: GitWorktreeInfo[];
  }) => void;
}): Promise<void> {
  const { action, session, onPromptDirty } = params;
  if (!session.cwd) {
    await executeSessionExitAction(action, session.id);
    return;
  }
  const worktrees = await getDesktopClient()
    .gitWorktrees({ cwd: session.cwd })
    .catch(() => [] as GitWorktreeInfo[]);
  const matchedWt = findSessionWorktree(session.cwd, worktrees);
  const plan = resolveWorktreeExitPlan(action, matchedWt);
  if (plan === "none" || !matchedWt) {
    await executeSessionExitAction(action, session.id);
    return;
  }
  if (plan === "auto-clean") {
    try {
      await removeSessionWorktree(session.cwd, matchedWt, worktrees, false);
    } catch {
      const refreshed = await getDesktopClient()
        .gitWorktrees({ cwd: session.cwd })
        .catch(() => [] as GitWorktreeInfo[]);
      const latestWt = findSessionWorktree(session.cwd, refreshed);
      if (latestWt) {
        onPromptDirty({ action, session, worktree: latestWt, worktrees: refreshed });
        return;
      }
    }
    await executeSessionExitAction(action, session.id);
    return;
  }
  onPromptDirty({ action, session, worktree: matchedWt, worktrees });
}
