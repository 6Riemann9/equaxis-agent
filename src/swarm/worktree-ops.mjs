import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { killProcessTree } from "#sandbox/process-tree";
import { spawnManaged } from "#sandbox/spawn-managed";
import {
  createWorktree,
  diffWorktree,
  inspectMergeConflicts,
  inspectWorktreeDirty,
  isGitRepository,
  mergeWorktreeBranch,
  removeWorktree,
  syncWorktreeBranch,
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

function execGitRevParse(execImpl, ref, cwd) {
  return new Promise((resolve) => {
    execImpl("git", ["rev-parse", "--verify", "--quiet", ref], { cwd, windowsHide: true }, (err, stdout) => {
      if (err) {
        resolve(null);
        return;
      }
      const sha = String(stdout ?? "").trim();
      resolve(/^[0-9a-f]{40,64}$/i.test(sha) ? sha : null);
    });
  });
}

function execGitCountStrict(execImpl, args, cwd) {
  return new Promise((resolve) => {
    execImpl("git", args, { cwd, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        const detail = String(stderr ?? err?.message ?? err).trim().slice(0, 240);
        resolve({ ok: false, count: null, error: detail || "git rev-list failed" });
        return;
      }
      const parsed = Number.parseInt(String(stdout ?? "").trim(), 10);
      if (!Number.isFinite(parsed) || parsed < 0) {
        resolve({ ok: false, count: null, error: `unexpected rev-list output: ${String(stdout ?? "").trim()}` });
        return;
      }
      resolve({ ok: true, count: parsed, error: null });
    });
  });
}

function execGitBranchDelete(execImpl, branch, cwd, { force = true } = {}) {
  return new Promise((resolve) => {
    execImpl("git", ["branch", force ? "-D" : "-d", branch], { cwd, windowsHide: true }, (err) => {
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
  worktreeMerged = false,
  mergedHeadSha = null,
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

  const wtExists = Boolean(resolvedWt && fs.existsSync(resolvedWt));
  const dirtyInfo = wtExists
    ? await inspectWorktreeDirty(resolvedWt, { execImpl })
    : { isRepo: false, dirty: false, modified: 0, untracked: 0, files: [] };

  let aheadCommits = 0;
  let revListError = null;
  let currentHeadSha = wtExists ? await execGitRevParse(execImpl, "HEAD", resolvedWt) : null;
  let branchSha = null;
  const isRepo = (branch || currentHeadSha) ? await isGitRepository(resolvedRoot, { execImpl }) : false;
  if (isRepo) {
    if (branch) {
      const branchRef = branch.startsWith("refs/") ? branch : `refs/heads/${branch}`;
      branchSha = await execGitRevParse(execImpl, branchRef, resolvedRoot);
      if (!currentHeadSha && branchSha) currentHeadSha = branchSha;
      if (branchSha) {
        const countRes = await execGitCountStrict(
          execImpl,
          ["rev-list", "--count", `${baseBranch}..${branchRef}`],
          resolvedRoot
        );
        if (!countRes.ok) {
          revListError = countRes.error;
        } else {
          aheadCommits = Math.max(aheadCommits, countRes.count);
        }
      }
    }
    if (currentHeadSha && currentHeadSha !== branchSha) {
      const countRes = await execGitCountStrict(
        execImpl,
        ["rev-list", "--count", `${baseBranch}..${currentHeadSha}`],
        resolvedRoot
      );
      if (!countRes.ok) {
        revListError = revListError || countRes.error;
      } else {
        aheadCommits = Math.max(aheadCommits, countRes.count);
      }
    }
  }

  // 仅当 worktree 已合并且工作区干净且 HEAD（及分支指针）精确匹配合并时刻的 commit SHA 时，才放行 squash/rebase 等非祖先提交
  const mergedShaMatches = Boolean(
    worktreeMerged &&
    !dirtyInfo.dirty &&
    mergedHeadSha &&
    currentHeadSha &&
    currentHeadSha === mergedHeadSha &&
    (!branchSha || branchSha === mergedHeadSha)
  );
  const hasUnmergedCommits = Boolean(revListError) || (aheadCommits > 0 && !mergedShaMatches);

  if (dirtyInfo.dirty || hasUnmergedCommits) {
    const refLabel = branch || currentHeadSha || "HEAD";
    const reasons = [];
    if (dirtyInfo.dirty) {
      reasons.push(
        `uncommitted changes (${dirtyInfo.files.slice(0, 5).join(", ")}${dirtyInfo.files.length > 5 ? ", …" : ""})`
      );
    }
    if (revListError) {
      reasons.push(`failed to verify unmerged commits for "${refLabel}" (${revListError})`);
    } else if (aheadCommits > 0 && !mergedShaMatches) {
      reasons.push(`${aheadCommits} unmerged commit(s) on branch "${refLabel}"`);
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
    aheadCommits,
    mergedShaMatches,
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

const MAX_VERIFY_OUTPUT_BYTES = 4 * 1024 * 1024;

/**
 * 探测 Windows 下可用的 PowerShell 可执行文件：优先 `pwsh`，不可用时回退 `powershell.exe`。
 */
export function resolveWindowsVerifyShell({ env = process.env, existsSyncImpl = fs.existsSync } = {}) {
  const pathRaw = String(env?.PATH ?? env?.Path ?? "");
  const pathEntries = pathRaw.split(path.win32.delimiter).map((p) => p.trim()).filter(Boolean);
  for (const dir of pathEntries) {
    const candidate = path.win32.join(dir, "pwsh.exe");
    if (existsSyncImpl(candidate)) {
      return { file: candidate, fallback: "powershell.exe", isPwsh: true };
    }
  }
  const systemRoot = String(env?.SystemRoot ?? env?.SYSTEMROOT ?? env?.windir ?? "").trim();
  if (systemRoot) {
    const winPs = path.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    if (existsSyncImpl(winPs)) {
      return { file: winPs, fallback: null, isPwsh: false };
    }
  }
  return { file: "powershell.exe", fallback: null, isPwsh: false };
}

function executeVerifyTarget(target, label, cwd, timeoutMs, options = {}) {
  const platform = options.platform ?? process.platform;
  const spawnFn = options.spawnImpl ?? spawnManaged;
  const killTreeFn = options.killProcessTreeImpl ?? killProcessTree;
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let totalBytes = 0;
    const chunks = [];
    let timeoutTimer = null;
    let killFallbackTimer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killFallbackTimer) clearTimeout(killFallbackTimer);
      resolve(result);
    };

    const appendOutput = (chunk) => {
      const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk ?? "");
      if (!text || totalBytes >= MAX_VERIFY_OUTPUT_BYTES) return;
      const remaining = MAX_VERIFY_OUTPUT_BYTES - totalBytes;
      const piece = text.length > remaining ? text.slice(0, remaining) : text;
      chunks.push(piece);
      totalBytes += piece.length;
    };

    let child;
    try {
      child = spawnFn(target.file, target.args, {
        cwd,
        env: options.env ?? process.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: platform !== "win32",
        processLabel: "swarm-verify"
      });
    } catch (err) {
      finish({
        command: label,
        ok: false,
        exitCode: 1,
        enoent: err?.code === "ENOENT",
        output: String(err instanceof Error ? err.message : err)
      });
      return;
    }

    child.stdout?.on("data", appendOutput);
    child.stderr?.on("data", appendOutput);

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        if (child?.pid) {
          void killTreeFn(child.pid, { platform, signal: "SIGKILL" }).catch(() => null);
        } else {
          try {
            child?.kill?.("SIGKILL");
          } catch {
            // catch-ok: 兜底终止无 pid 的 mock 子进程
          }
        }
        killFallbackTimer = setTimeout(() => {
          const out = chunks.join("").trim().slice(-2000);
          finish({
            command: label,
            ok: false,
            exitCode: 124,
            timedOut: true,
            output: out || `Verify command timed out after ${timeoutMs}ms`
          });
        }, 1500);
      }, timeoutMs);
    }

    child.on("error", (err) => {
      const out = chunks.join("").trim().slice(-2000);
      finish({
        command: label,
        ok: false,
        exitCode: typeof err?.code === "number" ? err.code : 1,
        enoent: err?.code === "ENOENT",
        timedOut,
        output: out || String(err?.message ?? err)
      });
    });

    child.on("close", (code, signal) => {
      const out = chunks.join("").trim().slice(-2000);
      if (timedOut) {
        finish({
          command: label,
          ok: false,
          exitCode: 124,
          timedOut: true,
          output: out || `Verify command timed out after ${timeoutMs}ms`
        });
        return;
      }
      if (code === 0 && !signal) {
        finish({ command: label, ok: true, exitCode: 0, output: out });
        return;
      }
      const exitCode = typeof code === "number" ? code : 1;
      finish({
        command: label,
        ok: false,
        exitCode,
        output: out || (signal ? `Terminated by signal ${signal}` : `Exited with code ${exitCode}`)
      });
    });
  });
}

export async function runVerifyCommand(cmdSpec, cwd, timeoutMs = 60_000, options = {}) {
  const isArray = Array.isArray(cmdSpec);
  const label = isArray ? cmdSpec.join(" ") : String(cmdSpec ?? "").trim();
  if (!label) {
    return { command: label, ok: false, exitCode: 1, output: "Empty verify command" };
  }
  const platform = options.platform ?? process.platform;
  if (isArray) {
    const res = await executeVerifyTarget(
      { file: String(cmdSpec[0]), args: cmdSpec.slice(1).map(String) },
      label,
      cwd,
      timeoutMs,
      options
    );
    const { enoent: _enoent, ...clean } = res;
    return clean;
  }
  if (platform === "win32") {
    const winShell = resolveWindowsVerifyShell({ env: options.env, existsSyncImpl: options.existsSyncImpl });
    const args = ["-NoProfile", "-NonInteractive", "-Command", label];
    const first = await executeVerifyTarget({ file: winShell.file, args }, label, cwd, timeoutMs, options);
    if (first.enoent && winShell.fallback) {
      const second = await executeVerifyTarget({ file: winShell.fallback, args }, label, cwd, timeoutMs, options);
      const { enoent: _enoent2, ...clean2 } = second;
      return clean2;
    }
    const { enoent: _enoent1, ...clean1 } = first;
    return clean1;
  }
  const res = await executeVerifyTarget({ file: "/bin/sh", args: ["-lc", label] }, label, cwd, timeoutMs, options);
  const { enoent: _enoent, ...clean } = res;
  return clean;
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
  let worktreeHeadSha = null;
  if (mergeRes?.merged) {
    const runDir = wtPath ? path.resolve(wtPath) : worktreeId ? worktreePath(resolvedRoot, worktreeId) : null;
    const effectiveExec = execImpl ?? execFile;
    if (runDir && fs.existsSync(runDir)) {
      worktreeHeadSha = await execGitRevParse(effectiveExec, "HEAD", runDir);
    }
    if (!worktreeHeadSha && branch) {
      worktreeHeadSha = await execGitRevParse(effectiveExec, `refs/heads/${branch}`, resolvedRoot);
    }
  }
  const enriched = worktreeHeadSha ? { ...mergeRes, worktreeHeadSha } : mergeRes;
  return verificationResults ? { ...enriched, verificationResults } : enriched;
}

/**
 * 无副作用诊断 Swarm Worker Worktree 与目标分支的合并冲突与 hunk 明细。
 */
export async function inspectSwarmWorktreeConflicts({
  projectRoot,
  worktreeId,
  worktreePath: wtPath,
  branch,
  targetBranch,
  autoCommit = true,
  maxFiles,
  maxHunksPerFile,
  maxSnippetChars,
  execImpl
} = {}) {
  const resolvedRoot = path.resolve(projectRoot ?? process.cwd());
  return await inspectMergeConflicts(resolvedRoot, {
    id: worktreeId,
    worktreePath: wtPath,
    branch,
    targetBranch,
    autoCommit,
    maxFiles,
    maxHunksPerFile,
    maxSnippetChars,
    execImpl
  });
}

/**
 * 将目标分支安全同步至 Swarm Worker 隔离 Worktree（冲突预检失败时保持 worktree 干净）。
 */
export async function syncSwarmWorktree({
  projectRoot,
  worktreeId,
  worktreePath: wtPath,
  branch,
  targetBranch,
  strategy = "rebase",
  autoCommit = true,
  commitMessage,
  execImpl
} = {}) {
  const resolvedRoot = path.resolve(projectRoot ?? process.cwd());
  return await syncWorktreeBranch(resolvedRoot, {
    id: worktreeId,
    worktreePath: wtPath,
    branch,
    targetBranch,
    strategy,
    autoCommit,
    commitMessage,
    execImpl
  });
}

/**
 * 在确保 Worker 进程树彻底退出后安全清理 Worktree 目录及可选分支。
 */
export async function cleanupSwarmWorktree({
  projectRoot,
  worktreeId,
  branch,
  deleteBranch = false,
  forceDeleteBranch = true,
  execImpl = execFile
} = {}) {
  const resolvedRoot = path.resolve(projectRoot ?? process.cwd());
  if (worktreeId) {
    await removeWorktree(resolvedRoot, worktreeId, { execImpl });
  }
  if (deleteBranch && branch) {
    try {
      const safeBranch = validateGitBranchName(branch);
      await execGitBranchDelete(execImpl, safeBranch, resolvedRoot, { force: forceDeleteBranch });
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
    force: Boolean(force),
    worktreeMerged: Boolean(member.worktreeMerged),
    mergedHeadSha: member.worktreeMergedHeadSha ?? null,
    execImpl
  });
  if (!guard.allowed) {
    const err = new Error(guard.reason);
    err.code = "EDIRTYWORKTREE";
    err.statusCode = 409;
    err.guard = guard;
    throw err;
  }
  return guard;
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
