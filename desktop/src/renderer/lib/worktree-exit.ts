import type { GitWorktreeInfo } from "@shared/protocol";

export type WorktreeExitAction = "archive" | "delete";
export type WorktreeExitPlan = "none" | "auto-clean" | "prompt-dirty";
export type WorktreeExitAgentAction = "merge" | "pr";

/**
 * 规范化本地路径，用于可靠比较会话目录与 Worktree 目录：
 * - 统一正斜杠并去除 Windows verbatim 前缀（\\?\ / //?/）
 * - 去除非根路径末尾斜杠与多余分隔符
 * - 对 Windows 盘符路径及反斜杠路径忽略大小写（含盘符大小写），POSIX 路径保持大小写敏感
 */
export function normalizeWorktreePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return "";

  const hasBackslash = trimmed.includes("\\");
  let normalized = trimmed.replace(/\\/g, "/");

  // 去除 Windows 扩展长路径前缀（\\?\C:\... 或 \\?\UNC\...）
  if (normalized.startsWith("//?/UNC/")) {
    normalized = "//" + normalized.slice("//?/UNC/".length);
  } else if (normalized.startsWith("//?/")) {
    normalized = normalized.slice("//?/".length);
  }

  // 保留 UNC 根前缀 `//`，折叠其余连续斜杠
  if (normalized.startsWith("//")) {
    normalized = "//" + normalized.slice(2).replace(/\/+/g, "/");
  } else {
    normalized = normalized.replace(/\/+/g, "/");
  }

  // 去掉尾部斜杠（保留 `/` 与 `X:/` 根目录）
  if (/^[a-zA-Z]:\/$/.test(normalized)) {
    // keep drive root as X:/
  } else if (/^[a-zA-Z]:$/.test(normalized)) {
    normalized = `${normalized}/`;
  } else if (normalized.length > 1) {
    normalized = normalized.replace(/\/+$/, "");
    if (/^[a-zA-Z]:$/.test(normalized)) {
      normalized = `${normalized}/`;
    }
  }

  const isWindowsPath = /^[a-zA-Z]:(\/|$)/.test(normalized) || normalized.startsWith("//") || hasBackslash;
  return isWindowsPath ? normalized.toLowerCase() : normalized;
}

/**
 * 从 worktree 列表中查找主工作树（非 bare 的 isMain 条目）。
 */
export function findMainWorktree(worktrees: readonly GitWorktreeInfo[]): GitWorktreeInfo | null {
  if (!Array.isArray(worktrees) || worktrees.length === 0) return null;
  return worktrees.find((wt) => wt.isMain && !wt.bare) ?? null;
}

/**
 * 解析仓库主分支名称；若主工作树处于 detached 或列表为空则返回默认分支名。
 */
export function resolveMainBranch(
  worktrees: readonly GitWorktreeInfo[],
  fallback = "main"
): string {
  const mainWt = findMainWorktree(worktrees);
  const candidate = mainWt?.branch?.trim();
  if (!candidate || candidate === "(detached)") {
    return fallback;
  }
  return candidate;
}

/**
 * 查找与给定会话工作目录精确匹配的隔离 Git Worktree。
 * 严格排除主工作树（isMain === true）与裸仓库（bare === true）。
 */
export function findSessionWorktree(
  sessionCwd: string,
  worktrees: readonly GitWorktreeInfo[]
): GitWorktreeInfo | null {
  if (!sessionCwd || !Array.isArray(worktrees) || worktrees.length === 0) {
    return null;
  }
  const target = normalizeWorktreePath(sessionCwd);
  if (!target) return null;

  for (const wt of worktrees) {
    if (wt.isMain || wt.bare) continue;
    if (!wt.path) continue;
    if (normalizeWorktreePath(wt.path) === target) {
      return wt;
    }
  }
  return null;
}

/**
 * 根据会话退出动作与匹配到的隔离 Worktree 决定退出策略：
 * - 无匹配隔离 worktree -> "none"
 * - 干净 worktree（!dirty && changedCount === 0） -> "auto-clean"
 * - 存在未提交变更 -> "prompt-dirty"
 */
export function resolveWorktreeExitPlan(
  action: WorktreeExitAction,
  worktree: GitWorktreeInfo | null | undefined
): WorktreeExitPlan {
  void action;
  if (!worktree || worktree.isMain || worktree.bare) {
    return "none";
  }
  if (!worktree.dirty && worktree.changedCount === 0) {
    return "auto-clean";
  }
  return "prompt-dirty";
}

/**
 * 为存在未提交变更的隔离 Worktree 会话构造安全合并回主分支或创建 PR 的 Agent 指令。
 */
export function buildWorktreeExitAgentPrompt(
  action: WorktreeExitAgentAction,
  branch: string,
  mainBranch = "main",
  locale: "zh" | "en" = "zh"
): string {
  const rawBranch = branch.trim();
  const isDetached = !rawBranch || rawBranch === "(detached)";
  const targetMain = mainBranch.trim() || "main";

  if (locale === "en") {
    const branchDesc = isDetached ? "the current detached HEAD" : `branch \`${rawBranch}\``;
    if (action === "merge") {
      return [
        `Please safely integrate the uncommitted work in this isolated worktree (${branchDesc}) back into \`${targetMain}\`:`,
        `1. Run \`git status\` and \`git diff\` first to review all modified and untracked files; never discard changes blindly.`,
        isDetached
          ? `2. Since HEAD is detached, create a descriptive branch first, then stage (avoiding secrets/build outputs) and commit with a clear message.`
          : `2. Stage the intended changes (avoiding secrets or build artifacts) and commit them cleanly on \`${rawBranch}\`.`,
        `3. Switch to \`${targetMain}\` in the main repository, verify its working tree is clean, and merge ${isDetached ? "the created branch" : `\`${rawBranch}\``} using \`git merge --no-ff\` (no force-push or destructive reset).`,
        `4. If merge conflicts occur, stop and list the conflicting files so I can resolve them safely. Otherwise run relevant checks/tests on \`${targetMain}\` and report the result.`
      ].join("\n");
    }

    return [
      `Please safely commit the work in this isolated worktree (${branchDesc}) and open a Pull Request against \`${targetMain}\`:`,
      `1. Run \`git status\` and \`git diff\` first to review all changes; exclude any secrets, \`.env\`, or build outputs.`,
      isDetached
        ? `2. Since HEAD is detached, create a descriptive feature branch first, then stage and commit the changes cleanly.`
        : `2. Stage and commit the changes cleanly on \`${rawBranch}\` with a descriptive commit message.`,
      `3. Run relevant verification checks, push the branch to \`origin\` (without \`--force\`), and create a PR targeting \`${targetMain}\` (e.g. \`gh pr create --base ${targetMain}\`).`,
      `4. Return the commit SHA, check results, and the PR URL.`
    ].join("\n");
  }

  const branchLabel = isDetached ? "当前游离 HEAD（请先从 HEAD 切出特性分支）" : `分支 \`${rawBranch}\``;
  if (action === "merge") {
    return [
      `请将当前隔离 Worktree（${branchLabel}）中的工作安全合并回主分支 \`${targetMain}\`：`,
      `1. 先运行 \`git status\` 与 \`git diff\` 检查全部未提交与未跟踪变更，严禁盲目丢弃改动或跳过敏感文件检查（勿提交 \`.env\`、密钥或构建产物）。`,
      isDetached
        ? `2. 当前处于 detached HEAD，请先基于当前 HEAD 创建命名清晰的特性分支，再暂存并提交变更。`
        : `2. 在 \`${rawBranch}\` 上暂存并提交当前有效变更，确保工作区干净。`,
      `3. 切回主仓库的 \`${targetMain}\` 分支确认状态干净后，使用 \`git merge --no-ff\` 安全合入${isDetached ? "该分支" : ` \`${rawBranch}\``}（严禁 \`reset --hard\` 或 \`--force\`）。`,
      `4. 若发生合并冲突请立即停止并列出冲突文件由我确认；合并成功后运行关键测试/类型检查并汇报结果。`
    ].join("\n");
  }

  return [
    `请将当前隔离 Worktree（${branchLabel}）中的变更安全提交并创建面向 \`${targetMain}\` 的 Pull Request（PR）：`,
    `1. 先运行 \`git status\` 与 \`git diff\` 核查全部未提交改动，确保不夹带 \`.env\`、密钥或构建产物。`,
    isDetached
      ? `2. 当前处于 detached HEAD，请先创建命名清晰的特性分支，再暂存并提交变更。`
      : `2. 在 \`${rawBranch}\` 上暂存并提交本次改动，保持提交信息简洁清晰。`,
    `3. 运行必要的校验后推送分支到 \`origin\`（禁止 \`--force\`），使用 \`gh pr create --base ${targetMain}\` 创建 PR（附带变更 Summary 与校验结果）。`,
    `4. 创建完成后汇报 Commit SHA、校验结果与 PR 链接。`
  ].join("\n");
}
