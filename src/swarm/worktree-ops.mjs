import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  createWorktree,
  diffWorktree,
  inspectWorktreeDirty,
  isGitRepository,
  mergeWorktreeBranch,
  removeWorktree,
  validateGitBranchName,
  worktreePath
} from "#sandbox/worktree";
import { sanitizeSwarmId } from "./board-store.mjs";
import { validateWorkerName } from "./roster-store.mjs";

export async function listSwarmWorktreeChangedFiles({ projectRoot, worktreePath: cwd, execImpl = execFile }) {
  const git = (dir, args) => new Promise((resolve, reject) => {
    execImpl("git", args, { cwd: dir, windowsHide: true, timeout: 5000, maxBuffer: 4 * 1024 * 1024 },
      (err, out) => err ? reject(err) : resolve(String(out)));
  });
  const head = (await git(projectRoot, ["rev-parse", "HEAD"])).trim();
  if (!/^[0-9a-f]{40,64}$/.test(head)) throw new Error("Missing base commit");
  const committed = await git(cwd, ["diff","--name-only","-z","--no-renames",head + "...HEAD","--"]);
  const status = await git(cwd, ["status","--porcelain=v1","-z","--no-renames","-uall","--"]);
  return [...new Set([...committed.split("\0"), ...status.split("\0").map(row => row.slice(3))].filter(Boolean))];
}

function execGitCount(execImpl, args, cwd) {
  return new Promise((resolve) => {
    execImpl("git", args, { cwd, windowsHide: true }, (err, stdout) => {
      if (err) {
        resolve(0);
        return;
      }
      resolve(Number.parseInt(String(stdout ?? "").trim(), 10) || 0);
    });
  });
}

function execGitBranchDelete(execImpl, branch, cwd) {
  return new Promise((resolve) => {
    execImpl("git", ["branch", "-D", branch], { cwd, windowsHide: true }, (err) => {
      resolve(!err);
    });
  });
}

/**
 * Fail-Closed 创建 Swarm Worker 隔离 Git Worktree：
 * 非 Git 仓库或创建失败一律抛出异常拒绝启动写者，绝不静默降级为共享工作目录。
 */
export async function createSwarmWorktree({
  projectRoot,
  swarmId,
  memberName,
  includeSync = true,
  linkDependencies = true,
  execImpl
} = {}) {
  const resolvedRoot = path.resolve(projectRoot ?? process.cwd());
  const safeSwarmId = sanitizeSwarmId(swarmId);
  const safeMember = validateWorkerName(memberName);

  const isRepo = await isGitRepository(resolvedRoot, { execImpl });
  if (!isRepo) {
    throw new Error(
      `Fail-Closed: workspace="worktree" requires a Git repository (not a git repo: ${resolvedRoot})`
    );
  }

  const worktreeId = `${safeSwarmId}-${safeMember}`;
  const branch = validateGitBranchName(`swarm/${safeSwarmId}/${safeMember}`);
  const createdPath = await createWorktree(resolvedRoot, worktreeId, {
    branch,
    includeSync,
    linkDependencies,
    execImpl
  });

  return {
    worktreeId,
    worktreePath: createdPath,
    branch
  };
}

/**
 * `kill` 前的 Worktree 安全守卫：
 * 若检测到未提交/未跟踪改动或未合入基线分支的提交且 `force !== true`，强制拒绝清理。
 */
export async function guardWorktreeBeforeKill({
  projectRoot,
  worktreeId,
  worktreePath: wtPath,
  branch,
  baseBranch = "HEAD",
  force = false,
  execImpl = execFile
} = {}) {
  if (force === true) {
    return {
      allowed: true,
      forced: true,
      dirty: false,
      hasUnmergedCommits: false,
      modified: 0,
      untracked: 0,
      aheadCommits: 0,
      files: []
    };
  }

  const resolvedRoot = path.resolve(projectRoot ?? process.cwd());
  const resolvedWt = wtPath
    ? path.resolve(wtPath)
    : worktreeId
      ? worktreePath(resolvedRoot, worktreeId)
      : null;

  if (!resolvedWt || !fs.existsSync(resolvedWt)) {
    return {
      allowed: true,
      dirty: false,
      hasUnmergedCommits: false,
      modified: 0,
      untracked: 0,
      aheadCommits: 0,
      files: []
    };
  }

  const dirtyInfo = await inspectWorktreeDirty(resolvedWt, { execImpl });
  let aheadCommits = 0;
  if (branch && await isGitRepository(resolvedRoot, { execImpl })) {
    aheadCommits = await execGitCount(
      execImpl,
      ["rev-list", "--count", `${baseBranch}..${branch}`],
      resolvedRoot
    );
  }

  const hasUnmergedCommits = aheadCommits > 0;
  if (dirtyInfo.dirty || hasUnmergedCommits) {
    const reasons = [];
    if (dirtyInfo.dirty) {
      reasons.push(
        `uncommitted changes (${dirtyInfo.files.slice(0, 5).join(", ")}${dirtyInfo.files.length > 5 ? ", …" : ""})`
      );
    }
    if (hasUnmergedCommits) {
      reasons.push(`${aheadCommits} unmerged commit(s) on branch "${branch}"`);
    }
    return {
      allowed: false,
      dirty: dirtyInfo.dirty,
      hasUnmergedCommits,
      modified: dirtyInfo.modified,
      untracked: dirtyInfo.untracked,
      aheadCommits,
      files: dirtyInfo.files,
      reason: `Refusing to kill worker: worktree has ${reasons.join(" and ")}. Inspect diff and merge first, or pass force: true.`
    };
  }

  return {
    allowed: true,
    dirty: false,
    hasUnmergedCommits: false,
    modified: 0,
    untracked: 0,
    aheadCommits: 0,
    files: []
  };
}

/**
 * 查看 Swarm Worker 隔离 Worktree 的完整 Diff（包含已提交分支差异与未提交变更）。
 */
export async function diffSwarmWorktree({
  projectRoot,
  worktreeId,
  worktreePath: wtPath,
  baseBranch = "HEAD",
  execImpl
} = {}) {
  const resolvedRoot = path.resolve(projectRoot ?? process.cwd());
  const target = wtPath ? path.resolve(wtPath) : worktreeId;
  return await diffWorktree(resolvedRoot, target, { baseBranch, execImpl });
}

function runVerifyCommand(cmdSpec, cwd, timeoutMs = 60_000) {
  return new Promise((resolve) => {
    const isArray = Array.isArray(cmdSpec);
    const label = isArray ? cmdSpec.join(" ") : String(cmdSpec ?? "").trim();
    if (!label) {
      resolve({ command: label, ok: false, exitCode: 1, output: "Empty verify command" });
      return;
    }
    const execTarget = isArray
      ? { file: String(cmdSpec[0]), args: cmdSpec.slice(1).map(String) }
      : process.platform === "win32"
        ? { file: "pwsh", args: ["-NoProfile", "-NonInteractive", "-Command", label] }
        : { file: "/bin/sh", args: ["-lc", label] };
    execFile(
      execTarget.file,
      execTarget.args,
      { cwd, windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const combined = `${String(stdout ?? "")}${stderr ? `\n${String(stderr)}` : ""}`.trim().slice(-2000);
        if (!err) {
          resolve({ command: label, ok: true, exitCode: 0, output: combined });
          return;
        }
        const exitCode = typeof err.code === "number" ? err.code : Number.isInteger(err.status) ? err.status : 1;
        resolve({
          command: label,
          ok: false,
          exitCode,
          output: combined || String(err.message ?? err)
        });
      }
    );
  });
}

/**
 * 合并 Swarm Worker Worktree 分支到主分支（强制执行 `git merge-tree` 无副作用冲突预检，
 * 并支持可选 Delivery Evidence Gate 验证命令）。
 */
export async function mergeSwarmWorktree({
  projectRoot,
  worktreeId,
  worktreePath: wtPath,
  branch,
  targetBranch,
  mode = "merge",
  dryRun = false,
  autoCommit = true,
  commitMessage,
  beforeMerge,
  verifyCommands,
  verifyTimeoutMs = 60_000,
  execImpl
} = {}) {
  const resolvedRoot = path.resolve(projectRoot ?? process.cwd());
  if (!dryRun && typeof beforeMerge === "function") {
    await beforeMerge({ projectRoot: resolvedRoot, branch, worktreeId, mode });
  }
  const cmds = Array.isArray(verifyCommands) ? verifyCommands.filter(Boolean) : [];
  let verificationResults = null;
  if (!dryRun && cmds.length > 0) {
    const runDir = wtPath ? path.resolve(wtPath) : worktreeId ? worktreePath(resolvedRoot, worktreeId) : null;
    if (!runDir || !fs.existsSync(runDir)) {
      return {
        ok: false,
        merged: false,
        dryRun: false,
        verificationFailed: true,
        verificationResults: [],
        error: "Delivery verification gate requires an existing worktree directory",
        summary: "Verification gate failed: worktree not found"
      };
    }
    verificationResults = [];
    for (const cmd of cmds) {
      const res = await runVerifyCommand(cmd, runDir, verifyTimeoutMs);
      verificationResults.push(res);
      if (!res.ok) {
        return {
          ok: false,
          merged: false,
          dryRun: false,
          precheckPassed: false,
          conflicted: false,
          conflicts: [],
          conflictedFiles: [],
          verificationFailed: true,
          verificationResults,
          error: `Delivery verification failed for "${res.command}" (exit ${res.exitCode}): ${res.output.slice(-400)}`,
          summary: `Verification gate failed (${res.command})`
        };
      }
    }
  }
  const mergeRes = await mergeWorktreeBranch(resolvedRoot, {
    id: worktreeId,
    worktreePath: wtPath,
    branch,
    targetBranch,
    mode,
    dryRun,
    autoCommit,
    commitMessage,
    execImpl
  });
  return verificationResults ? { ...mergeRes, verificationResults } : mergeRes;
}

/**
 * 在确保 Worker 进程树彻底退出后安全清理 Worktree 目录及可选分支。
 */
export async function cleanupSwarmWorktree({
  projectRoot,
  worktreeId,
  branch,
  deleteBranch = false,
  execImpl = execFile
} = {}) {
  const resolvedRoot = path.resolve(projectRoot ?? process.cwd());
  if (worktreeId) {
    await removeWorktree(resolvedRoot, worktreeId, { execImpl });
  }
  if (deleteBranch && branch) {
    try {
      const safeBranch = validateGitBranchName(branch);
      await execGitBranchDelete(execImpl, safeBranch, resolvedRoot);
    } catch {
      // catch-ok: 清理分支失败不阻塞 worktree 回收流程
    }
  }
}

/**
 * 校验成员是否使用隔离 Worktree，并在 kill 前执行脏区/未合入保护检查。
 */
export async function assertMemberKillableWorktree(projectRoot, member, { force = false, execImpl } = {}) {
  if (member.workspaceMode !== "worktree" || !member.worktreePath) return;
  const guard = await guardWorktreeBeforeKill({
    projectRoot,
    worktreeId: member.worktreeId,
    worktreePath: member.worktreePath,
    branch: member.worktreeBranch,
    force: Boolean(force) || Boolean(member.worktreeMerged),
    execImpl
  });
  if (!guard.allowed) {
    const err = new Error(guard.reason);
    err.code = "EDIRTYWORKTREE";
    err.statusCode = 409;
    err.guard = guard;
    throw err;
  }
}

/**
 * 校验并返回具备隔离 Worktree 的成员对象。
 */
export function requireWorktreeMember(store, name) {
  const member = store.getMember(name);
  if (!member) throw new Error(`Unknown swarm worker: "${name}"`);
  if (member.workspaceMode !== "worktree" || !member.worktreePath) {
    throw new Error(`Worker "${name}" does not use an isolated worktree`);
  }
  return member;
}
