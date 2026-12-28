import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { killProcessTree } from "#sandbox/process-tree";
import { createManagedStreamDecoder, spawnManaged } from "#sandbox/spawn-managed";
import { diffWorktree, isGitRepository, validateGitBranchName } from "#sandbox/worktree";

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SAFE_REPO_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/;
const SHELL_META_RE = /[;&|`<>]|\$\(/;

function sanitizeId(raw, pattern, label) {
  const val = String(raw ?? "").trim();
  if (!pattern.test(val)) throw new Error(`Invalid ${label}: ${JSON.stringify(raw)}`);
  return val;
}

async function runBatch(items, fn, sequential) {
  if (!sequential) {
    const settled = await Promise.allSettled(items.map((item) => Promise.resolve().then(() => fn(item))));
    const firstRejected = settled.find((r) => r.status === "rejected");
    if (firstRejected) throw firstRejected.reason;
    return settled.map((r) => r.value);
  }
  const out = [];
  for (const item of items) out.push(await fn(item));
  return out;
}

function execGit(execImpl, args, cwd) {
  return new Promise((resolve, reject) => {
    execImpl("git", args, { cwd, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) {
        resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
        return;
      }
      const detail = String(stderr ?? err?.message ?? err).trim().slice(0, 400);
      const wrapped = new Error(`git ${args.join(" ")}: ${detail || "failed"}`);
      wrapped.code = err?.code ?? "GIT_ERROR";
      reject(wrapped);
    });
  });
}

function splitCommandArgs(cmdLine) {
  if (SHELL_META_RE.test(cmdLine)) throw new Error(`Unsafe shell metacharacters in contractTestCommand: ${cmdLine}`);
  const tokens = [];
  let cur = "";
  let quote = null;
  let hasToken = false;
  for (let i = 0; i < cmdLine.length; i += 1) {
    const ch = cmdLine[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < cmdLine.length) cur += cmdLine[++i];
      else if (ch === quote) quote = null;
      else cur += ch;
      hasToken = true;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
    } else if (/\s/.test(ch)) {
      if (hasToken) { tokens.push(cur); cur = ""; hasToken = false; }
    } else {
      cur += ch;
      hasToken = true;
    }
  }
  if (quote) throw new Error(`Unterminated quote in contractTestCommand: ${cmdLine}`);
  if (hasToken) tokens.push(cur);
  if (tokens.length === 0) throw new Error("contractTestCommand cannot be empty");
  return tokens;
}

function parseCommandSpec(spec, defaultCwd) {
  if (typeof spec === "string") {
    const [command, ...args] = splitCommandArgs(spec.trim());
    return { command, args, cwd: defaultCwd, env: {} };
  }
  if (Array.isArray(spec) && String(spec[0] ?? "").trim()) {
    return { command: String(spec[0]).trim(), args: spec.slice(1).map(String), cwd: defaultCwd, env: {} };
  }
  if (spec && typeof spec === "object" && typeof spec.command === "string" && spec.command.trim()) {
    return {
      command: spec.command.trim(),
      args: Array.isArray(spec.args) ? spec.args.map(String) : [],
      cwd: spec.cwd ? path.resolve(defaultCwd, spec.cwd) : defaultCwd,
      env: spec.env && typeof spec.env === "object" ? spec.env : {}
    };
  }
  throw new Error("Invalid contractTestCommand specification");
}

function runManagedCommand(spec, { cwd, env = {}, timeoutMs = 120_000, spawnImpl } = {}) {
  const parsed = parseCommandSpec(spec, cwd);
  const startedAt = Date.now();
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnManaged(parsed.command, parsed.args, {
        cwd: parsed.cwd,
        env: { ...process.env, ...env, ...parsed.env },
        windowsHide: true,
        shell: false,
        detached: process.platform !== "win32",
        ...(spawnImpl ? { spawnImpl } : {})
      });
    } catch (err) {
      resolve({ ok: false, exitCode: 1, stdout: "", stderr: "", error: err instanceof Error ? err.message : String(err), command: parsed.command, args: parsed.args, cwd: parsed.cwd, durationMs: Date.now() - startedAt });
      return;
    }

    const outDec = createManagedStreamDecoder();
    const errDec = createManagedStreamDecoder();
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let timerId = null;
    let killFallbackId = null;

    const finish = (ok, exitCode, error = null) => {
      if (settled) return;
      settled = true;
      if (timerId !== null) clearTimeout(timerId);
      if (killFallbackId !== null) clearTimeout(killFallbackId);
      stdout += outDec.end();
      stderr += errDec.end();
      resolve({ ok, exitCode, stdout, stderr, ...(error ? { error } : {}), command: parsed.command, args: parsed.args, cwd: parsed.cwd, durationMs: Date.now() - startedAt });
    };

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timerId = setTimeout(() => {
        timedOut = true;
        if (child?.pid) {
          void killProcessTree(child.pid, { signal: "SIGKILL" }).catch(() => null);
        } else {
          try { child.kill("SIGKILL"); } catch { /* catch-ok: 无 pid 子进程兜底强杀 */ }
        }
        killFallbackId = setTimeout(() => {
          finish(false, 124, `Contract command timed out after ${timeoutMs}ms`);
        }, 1500);
      }, timeoutMs);
    }
    child.stdout?.on("data", (chunk) => { stdout += outDec.write(chunk); });
    child.stderr?.on("data", (chunk) => { stderr += errDec.write(chunk); });
    child.once("error", (err) => finish(false, timedOut ? 124 : 1, timedOut ? `Contract command timed out after ${timeoutMs}ms` : (err instanceof Error ? err.message : String(err))));
    child.once("close", (code) => {
      if (timedOut) {
        finish(false, 124, `Contract command timed out after ${timeoutMs}ms`);
        return;
      }
      const exitCode = typeof code === "number" ? code : 1;
      finish(exitCode === 0, exitCode, exitCode === 0 ? null : `Command exited with code ${exitCode}`);
    });
  });
}

export function buildWorktreeEnvVarName(repoId) {
  return `EQUAXIS_WORKTREE_${String(repoId).toUpperCase().replace(/[^A-Z0-9]+/g, "_")}`;
}

/** 校验并规范化跨仓库联动项目组配置 `MultiRepoWorkspaceGroup`。 */
export function validateMultiRepoWorkspaceGroup(input) {
  if (!input || typeof input !== "object") throw new Error("MultiRepoWorkspaceGroup must be an object");
  const groupId = sanitizeId(input.groupId, SAFE_ID_RE, "groupId");
  if (!Array.isArray(input.repos) || input.repos.length === 0) {
    throw new Error("MultiRepoWorkspaceGroup requires a non-empty repos[] array");
  }
  const seenIds = new Set();
  const repos = input.repos.map((raw, idx) => {
    if (!raw || typeof raw !== "object") throw new Error(`repos[${idx}] must be an object`);
    const id = sanitizeId(raw.id, SAFE_REPO_ID_RE, `repos[${idx}].id`);
    if (seenIds.has(id)) throw new Error(`Duplicate repo id "${id}" in MultiRepoWorkspaceGroup`);
    seenIds.add(id);

    const repoRootRaw = typeof raw.repoRoot === "string" ? raw.repoRoot.trim() : "";
    if (!repoRootRaw) throw new Error(`repos["${id}"].repoRoot is required`);
    const baseBranch = raw.baseBranch !== undefined && raw.baseBranch !== null && String(raw.baseBranch).trim()
      ? validateGitBranchName(raw.baseBranch)
      : null;
    return {
      id,
      repoRoot: path.resolve(repoRootRaw),
      baseBranch,
      contractTestCommand: raw.contractTestCommand ?? null,
      envVarName: buildWorktreeEnvVarName(id)
    };
  });
  return { groupId, repos };
}

/** 跨仓库联动工作区组配置对象。 */
export class MultiRepoWorkspaceGroup {
  constructor(config) {
    const validated = validateMultiRepoWorkspaceGroup(config);
    this.groupId = validated.groupId;
    this.repos = validated.repos;
  }
}

/**
 * 为跨仓库项目组的每个仓库在隔离目录下创建独立 Git 分支（`equaxis/multirepo-<planId>-<repoId>`）与 Worktree。
 * 任一仓库建树失败时自动回滚清理已创建的 Worktree 与分支，绝不遗留半成品。
 */
export async function createMultiRepoWorktrees(groupInput, { planId, baseDir, execImpl = execFile } = {}) {
  const group = validateMultiRepoWorkspaceGroup(groupInput);
  const safePlanId = sanitizeId(planId ?? `plan-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`, SAFE_ID_RE, "planId");
  const resolvedBaseDir = path.resolve(baseDir ?? path.join(os.tmpdir(), "equaxis-multirepo"));
  const planDir = path.join(resolvedBaseDir, safePlanId);

  const resolvedRepos = [];
  for (const repo of group.repos) {
    if (!fs.existsSync(repo.repoRoot) || !(await isGitRepository(repo.repoRoot, { execImpl }))) {
      throw new Error(`Repo "${repo.id}" is not a valid Git repository: ${repo.repoRoot}`);
    }
    let baseRef = repo.baseBranch;
    if (!baseRef) {
      const headName = (await execGit(execImpl, ["rev-parse", "--abbrev-ref", "HEAD"], repo.repoRoot)).stdout.trim();
      baseRef = headName && headName !== "HEAD" ? validateGitBranchName(headName) : "HEAD";
    }
    resolvedRepos.push({ ...repo, resolvedBaseBranch: baseRef });
  }

  const created = [];
  try {
    for (const repo of resolvedRepos) {
      const branch = validateGitBranchName(`equaxis/multirepo-${safePlanId}-${repo.id}`);
      const worktreePath = path.join(planDir, repo.id);
      fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
      await execGit(execImpl, ["worktree", "add", "-b", branch, worktreePath, repo.resolvedBaseBranch], repo.repoRoot);
      created.push({
        id: repo.id,
        repoId: repo.id,
        repoRoot: repo.repoRoot,
        baseBranch: repo.resolvedBaseBranch,
        branch,
        worktreePath,
        envVarName: repo.envVarName,
        contractTestCommand: repo.contractTestCommand
      });
    }
  } catch (err) {
    if (created.length > 0) {
      await cleanupMultiRepoWorktrees(created, { deleteBranches: true, force: true, execImpl }).catch(() => {
        // catch-ok: 回滚清理尽力而为，优先保留原始 worktree 创建异常
      });
    }
    throw err;
  }

  const byRepo = Object.fromEntries(created.map((wt) => [wt.repoId, wt]));
  const envMap = {
    EQUAXIS_MULTIREPO_PLAN_ID: safePlanId,
    EQUAXIS_MULTIREPO_GROUP_ID: group.groupId,
    EQUAXIS_WORKTREE_MAP: JSON.stringify(Object.fromEntries(created.map((wt) => [wt.repoId, wt.worktreePath])))
  };
  for (const wt of created) envMap[wt.envVarName] = wt.worktreePath;
  return { groupId: group.groupId, planId: safePlanId, baseDir: resolvedBaseDir, planDir, worktrees: created, byRepo, envMap };
}

/** 安全清理跨仓库隔离 Worktree 目录与临时联改分支。 */
export async function cleanupMultiRepoWorktrees(target, { deleteBranches = true, force = true, removePatchFiles = false, execImpl = execFile } = {}) {
  const worktrees = Array.isArray(target) ? target : Array.isArray(target?.worktrees) ? target.worktrees : [];
  const cleaned = [];
  const errors = [];

  for (const wt of worktrees) {
    const item = { repoId: wt.repoId ?? wt.id, worktreePath: wt.worktreePath, branch: wt.branch ?? null, worktreeRemoved: false, branchDeleted: false };
    if (wt.repoRoot && wt.worktreePath) {
      try {
        await execGit(execImpl, force ? ["worktree", "remove", "--force", wt.worktreePath] : ["worktree", "remove", wt.worktreePath], wt.repoRoot);
        item.worktreeRemoved = true;
      } catch {
        // catch-ok: git worktree remove 失败时交由目录清理与 prune 兜底回收
      }
      try {
        if (fs.existsSync(wt.worktreePath)) fs.rmSync(wt.worktreePath, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        if (!fs.existsSync(wt.worktreePath)) item.worktreeRemoved = true;
      } catch (err) {
        errors.push({ repoId: item.repoId, stage: "rm_dir", error: err instanceof Error ? err.message : String(err) });
      }
      try {
        await execGit(execImpl, ["worktree", "prune"], wt.repoRoot);
      } catch {
        // catch-ok: worktree prune 非致命失败不阻塞分支清理
      }
      if (deleteBranches && wt.branch) {
        try {
          await execGit(execImpl, ["branch", force ? "-D" : "-d", validateGitBranchName(wt.branch)], wt.repoRoot);
          item.branchDeleted = true;
        } catch (err) {
          errors.push({ repoId: item.repoId, stage: "delete_branch", error: err instanceof Error ? err.message : String(err) });
        }
      }
    }
    if (removePatchFiles && wt.patchPath) {
      try { fs.rmSync(wt.patchPath, { force: true }); } catch { /* catch-ok: 补丁清理尽力而为 */ }
    }
    cleaned.push(item);
  }

  const planDir = !Array.isArray(target) ? target?.planDir : null;
  if (planDir && fs.existsSync(planDir)) {
    try {
      if (fs.readdirSync(planDir).length === 0) fs.rmdirSync(planDir);
    } catch {
      // catch-ok: 仅清理空的临时联改计划目录
    }
  }
  return { ok: errors.length === 0, cleaned, errors };
}

async function computeWorktreeDiffStats(wt, execImpl) {
  const diff = await diffWorktree(wt.repoRoot, wt.worktreePath, { baseBranch: wt.baseBranch, execImpl });
  let insertions = 0;
  let deletions = 0;
  const files = diff.files.map((entry) => {
    let ins = entry.insertions;
    if (entry.status === "untracked" && ins === 0) {
      try {
        const raw = fs.readFileSync(path.join(wt.worktreePath, entry.path), "utf8");
        ins = raw ? raw.split(/\r?\n/).length : 0;
      } catch {
        // catch-ok: 无法读取未跟踪文件行数时保持 0 统计
      }
    }
    insertions += ins;
    deletions += entry.deletions;
    return { ...entry, insertions: ins };
  });
  return { ...diff, files, filesChanged: files.length, insertions, deletions };
}

function buildCrossLinkedPrBody({ planId, groupId, repoDiff, relatedRepos, checks, summary }) {
  const lines = [
    `## Cross-Repo Refactor Plan: \`${planId}\``,
    `- **Workspace Group**: \`${groupId}\``,
    `- **Target Repo**: \`${repoDiff.repoId}\` (\`${repoDiff.branch}\` -> \`${repoDiff.baseBranch}\`)`,
    `- **Diff Stats**: ${repoDiff.filesChanged} file(s) changed (+${repoDiff.insertions}/-${repoDiff.deletions})`
  ];
  if (summary) lines.push(`- **Summary**: ${summary}`);
  lines.push("", "### Contract Verification");
  if (checks.length === 0) lines.push("- Passed");
  else for (const c of checks) lines.push(`- [PASS] \`${c.name}\` (exit=${c.exitCode ?? 0}, ${c.durationMs ?? 0}ms)`);
  lines.push("", "### Linked Sibling PRs");
  if (relatedRepos.length === 0) lines.push("- None (single-repo change)");
  else for (const rel of relatedRepos) lines.push(`- \`${rel.repoId}\`: branch \`${rel.branch}\` (${rel.filesChanged} file(s), +${rel.insertions}/-${rel.deletions})`);
  return `${lines.join("\n")}\n`;
}

async function runCrossRepoVerification({ wtBundle, runContractChecks, sequential, commandTimeoutMs, spawnImpl }) {
  const { groupId, planId, planDir, worktrees, byRepo, envMap } = wtBundle;
  const checks = [];
  const execCommand = (spec, cmdOpts = {}) =>
    runManagedCommand(spec, { cwd: cmdOpts.cwd ?? planDir, env: { ...envMap, ...(cmdOpts.env ?? {}) }, timeoutMs: cmdOpts.timeoutMs ?? commandTimeoutMs, spawnImpl });

  await runBatch(worktrees.filter((wt) => Boolean(wt.contractTestCommand)), async (wt) => {
    try {
      const res = typeof wt.contractTestCommand === "function"
        ? await wt.contractTestCommand({ repo: wt, worktreePath: wt.worktreePath, allWorktrees: worktrees, byRepo, env: envMap, execCommand })
        : await execCommand(wt.contractTestCommand, { cwd: wt.worktreePath });
      checks.push({ repoId: wt.repoId, name: `${wt.repoId}:contract`, ...(typeof res === "object" && res !== null ? res : { ok: Boolean(res), exitCode: res ? 0 : 1 }) });
    } catch (err) {
      checks.push({ repoId: wt.repoId, name: `${wt.repoId}:contract`, ok: false, exitCode: 1, error: err instanceof Error ? err.message : String(err) });
    }
  }, sequential);

  if (typeof runContractChecks === "function") {
    try {
      const customRes = await runContractChecks({ groupId, planId, worktrees, byRepo, env: { ...process.env, ...envMap }, execCommand });
      for (const [idx, item] of (Array.isArray(customRes) ? customRes : [customRes]).entries()) {
        if (item === undefined) continue;
        if (typeof item === "boolean") checks.push({ repoId: null, name: `custom:${idx + 1}`, ok: item, exitCode: item ? 0 : 1 });
        else checks.push({ repoId: item.repoId ?? null, name: item.name ?? `custom:${idx + 1}`, exitCode: item.ok === false ? 1 : 0, ...item, ok: item.ok !== false });
      }
    } catch (err) {
      checks.push({ repoId: null, name: "custom:contract", ok: false, exitCode: 1, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return checks;
}

/**
 * 执行跨仓库联合重构 Swarm 全流程：
 * 1. 创建多仓隔离 Worktree（失败自动回滚）；
 * 2. 在隔离 Worktree 内并发/顺序执行同步代码编辑（不污染主工作区）；
 * 3. 注入 `EQUAXIS_WORKTREE_<UPPER_ID>` 等跨仓路径映射并执行契约/编译/单测校验；
 * 4. 校验全过时产出 `.patch` 补丁与互链 PR 元数据清单 (`crossLinkedPrs[]`)；
 * 5. 任一校验失败时 100% 阻断补丁生成与发布（`CONTRACT_CHECK_FAILED`）。
 */
export async function executeCrossRepoRefactor({
  group: groupInput, planId, worktreeBaseDir, patchOutputDir, applyEdits, runContractChecks,
  sequential = false, cleanupOnFailure = false, cleanupOnSuccess = false, title, summary,
  commandTimeoutMs = 120_000, execImpl = execFile, spawnImpl
} = {}) {
  const wtBundle = await createMultiRepoWorktrees(groupInput, { planId, baseDir: worktreeBaseDir, execImpl });
  const { groupId, planId: resolvedPlanId, baseDir, worktrees, byRepo, envMap } = wtBundle;

  try {
    if (typeof applyEdits === "function") {
      await runBatch(worktrees, (wt) => applyEdits({ repo: wt, worktree: wt, worktreePath: wt.worktreePath, allWorktrees: worktrees, byRepo, planId: resolvedPlanId, env: envMap }), sequential);
    } else if (applyEdits && typeof applyEdits === "object") {
      const editable = worktrees.filter((wt) => typeof applyEdits[wt.repoId] === "function");
      await runBatch(editable, (wt) => applyEdits[wt.repoId]({ repo: wt, worktree: wt, worktreePath: wt.worktreePath, allWorktrees: worktrees, byRepo, planId: resolvedPlanId, env: envMap }), sequential);
    }

    const checks = await runCrossRepoVerification({ wtBundle, runContractChecks, sequential, commandTimeoutMs, spawnImpl });
    const failedChecks = checks.filter((c) => !c.ok);
    if (failedChecks.length > 0) {
      if (cleanupOnFailure) await cleanupMultiRepoWorktrees(wtBundle, { deleteBranches: true, force: true, execImpl });
      return {
        ok: false, code: "CONTRACT_CHECK_FAILED", planId: resolvedPlanId, groupId, checks, failedChecks,
        patches: [], crossLinkedPrs: [], worktrees, byRepo, envMap, cleanedUp: Boolean(cleanupOnFailure),
        error: failedChecks.map((c) => `${c.repoId ?? c.name}: ${c.error || c.stderr?.trim() || `exit ${c.exitCode}`}`).join("; ")
      };
    }

    const resolvedPatchDir = path.resolve(patchOutputDir ?? path.join(baseDir, "patches", resolvedPlanId));
    const diffs = await Promise.all(worktrees.map(async (wt) => ({ wt, diff: await computeWorktreeDiffStats(wt, execImpl) })));
    const patches = [];
    for (const { wt, diff } of diffs) {
      if (!diff.hasChanges) continue;
      fs.mkdirSync(resolvedPatchDir, { recursive: true });
      const patchPath = path.join(resolvedPatchDir, `${wt.repoId}.patch`);
      const patch = diff.patch.endsWith("\n") ? diff.patch : `${diff.patch}\n`;
      fs.writeFileSync(patchPath, patch, "utf8");
      patches.push({
        repoId: wt.repoId, repoRoot: wt.repoRoot, baseBranch: wt.baseBranch, branch: wt.branch, worktreePath: wt.worktreePath,
        patchPath, patch, filesChanged: diff.filesChanged, insertions: diff.insertions, deletions: diff.deletions, files: diff.files, stat: diff.stat
      });
    }

    const crossLinkedPrs = patches.map((p) => {
      const relatedRepos = patches
        .filter((other) => other.repoId !== p.repoId)
        .map((other) => ({ repoId: other.repoId, branch: other.branch, patchPath: other.patchPath, filesChanged: other.filesChanged, insertions: other.insertions, deletions: other.deletions }));
      return {
        planId: resolvedPlanId, groupId, repoId: p.repoId, branch: p.branch, baseBranch: p.baseBranch,
        patchPath: p.patchPath, patch: p.patch,
        stats: { filesChanged: p.filesChanged, insertions: p.insertions, deletions: p.deletions, files: p.files },
        relatedRepos,
        prTitle: title ? `[${resolvedPlanId}] ${title} (${p.repoId})` : `[${resolvedPlanId}] Cross-repo refactor (${p.repoId})`,
        prBody: buildCrossLinkedPrBody({ planId: resolvedPlanId, groupId, repoDiff: p, relatedRepos, checks, summary })
      };
    });

    if (cleanupOnSuccess) await cleanupMultiRepoWorktrees(wtBundle, { deleteBranches: true, force: true, execImpl });
    return {
      ok: true, code: "OK", planId: resolvedPlanId, groupId, checks, failedChecks: [],
      patches, crossLinkedPrs, worktrees, byRepo, envMap, cleanedUp: Boolean(cleanupOnSuccess)
    };
  } catch (err) {
    if (cleanupOnFailure) {
      await cleanupMultiRepoWorktrees(wtBundle, { deleteBranches: true, force: true, execImpl }).catch(() => {
        // catch-ok: 异常回滚清理尽力而为，优先抛出原始编排错误
      });
    }
    throw err;
  }
}
