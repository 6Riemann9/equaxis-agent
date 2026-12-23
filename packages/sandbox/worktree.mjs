import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertPathInside } from "./workspace-guard.mjs";
import { ensureGitInfoExcludeRules, resolveProjectRuntimeDir } from "#protocol/equaxis-paths";

const OWN_PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const MAX_DIFF_PATCH_CHARS = 256 * 1024;

function execGit(execImpl, args, cwd, extraEnv) {
  return new Promise((resolve, reject) => {
    const opts = {
      cwd,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
      ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {})
    };
    execImpl("git", args, opts, (error, stdout, stderr) => {
      if (error) {
        const detail = String(stderr ?? error?.message ?? error).trim().slice(0, 300);
        const wrapped = new Error(`git ${args.join(" ")}: ${detail || "failed"}`);
        wrapped.code = error?.code ?? "GIT_ERROR";
        reject(wrapped);
      } else {
        resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      }
    });
  });
}

function execGitAllowExit(execImpl, args, cwd, extraEnv) {
  return new Promise((resolve) => {
    const opts = {
      cwd,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
      ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {})
    };
    execImpl("git", args, opts, (error, stdout, stderr) => {
      const code = error
        ? (typeof error.code === "number" ? error.code : Number.isInteger(error.status) ? error.status : 1)
        : 0;
      resolve({
        code,
        stdout: String(stdout ?? ""),
        stderr: String(stderr ?? (error && code !== 1 ? error.message : "") ?? "")
      });
    });
  });
}

/**
 * 校验 Git 分支名称，防止 `-` 选项注入与非法引用字符。
 */
export function validateGitBranchName(rawBranch) {
  const branch = String(rawBranch ?? "").trim();
  if (
    !branch ||
    branch.startsWith("-") ||
    branch.includes("..") ||
    branch.includes("@{") ||
    /[\s\0\r\n~^:?*[\]\\]/.test(branch) ||
    branch.endsWith(".") ||
    branch.endsWith(".lock")
  ) {
    throw new Error(`Invalid or unsafe git branch name: "${branch}"`);
  }
  return branch;
}

export function worktreePath(projectRoot, id) {
  const worktreesDir = resolveProjectRuntimeDir(projectRoot, { defaultSubdir: "worktrees" });
  const raw = String(id ?? "").trim();
  const safeId = raw.replace(/[^A-Za-z0-9_.-]/g, "_");
  if (!raw || !safeId || safeId === "." || safeId === ".." || safeId.startsWith(".") || safeId.includes("..")) {
    throw new Error(`Invalid or unsafe worktree id: "${id}"`);
  }
  const target = path.join(worktreesDir, safeId);
  const { absPath, relPath } = assertPathInside(target, worktreesDir);
  if (!relPath || relPath === "." || relPath.includes("/") || relPath.includes("\\")) {
    throw new Error(`Worktree path must be a direct child of worktrees directory: "${id}"`);
  }
  return absPath;
}

export async function isGitRepository(projectRoot, options = {}) {
  const execImpl = options.execImpl ?? execFile;
  try {
    await execGit(execImpl, ["rev-parse", "--is-inside-work-tree"], projectRoot);
    return true;
  } catch {
    return false;
  }
}

function compileGlobMatcher(rawPattern) {
  const norm = String(rawPattern ?? "").replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  if (!norm || norm.includes("\0")) return null;
  if (norm === ".." || norm.startsWith("../") || norm.includes("/../") || norm.endsWith("/..")) return null;
  if (/^[A-Za-z]:/.test(norm)) return null;

  const hasSlash = norm.includes("/");
  const escapeRe = (ch) => (/[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch);
  let regexBody = "";
  for (let i = 0; i < norm.length; i += 1) {
    if (norm[i] === "*" && norm[i + 1] === "*") {
      if (norm[i + 2] === "/") {
        regexBody += "(?:.+/)?";
        i += 2;
      } else {
        regexBody += ".*";
        i += 1;
      }
    } else if (norm[i] === "*") {
      regexBody += "[^/]*";
    } else if (norm[i] === "?") {
      regexBody += "[^/]";
    } else {
      regexBody += escapeRe(norm[i]);
    }
  }
  const fullRe = hasSlash
    ? new RegExp(`^(?:${regexBody})(?:/.*)?$`)
    : new RegExp(`^(?:.*/)?(?:${regexBody})(?:/.*)?$`);
  return fullRe;
}

function collectWorktreeFiles(projectRoot, { allowNodeModules = false, allowTarget = false } = {}) {
  const files = [];
  const rootAbs = path.resolve(projectRoot);
  const walk = (dirAbs) => {
    let entries;
    try {
      entries = fs.readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.name === ".git") continue;
      if (!allowNodeModules && entry.name === "node_modules") continue;
      if (!allowTarget && entry.name === "target") continue;
      const abs = path.join(dirAbs, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.isFile()) {
        const relPath = path.relative(rootAbs, abs).replaceAll("\\", "/");
        if (relPath && relPath !== ".worktreeinclude") {
          files.push({ abs, relPath });
        }
      }
    }
  };
  walk(rootAbs);
  return files;
}

/**
 * 读取 `.worktreeinclude` 并安全拷贝白名单未跟踪文件到新 worktree（对齐 path_guard.rs 通配符与否定规则，严格防目录穿越与 symlink）。
 */
export function syncWorktreeIncludes(projectRoot, targetWorktree) {
  const resolvedRoot = path.resolve(projectRoot);
  const includeFile = path.join(resolvedRoot, ".worktreeinclude");
  if (!fs.existsSync(includeFile)) return [];
  const rawLines = fs.readFileSync(includeFile, "utf8").split(/\r?\n/);
  const includes = [];
  const negations = [];

  for (const line of rawLines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const isNeg = trimmed.startsWith("!");
    const pat = (isNeg ? trimmed.slice(1) : trimmed).trim().replace(/^\/+|\/+$/g, "");
    const re = compileGlobMatcher(pat);
    if (!re) continue;
    if (isNeg) negations.push(re);
    else includes.push({ pat, re });
  }

  if (includes.length === 0) return [];
  const allowNodeModules = includes.some((r) => r.pat.includes("node_modules"));
  const allowTarget = includes.some((r) => r.pat === "target" || r.pat.startsWith("target/"));
  const candidates = collectWorktreeFiles(resolvedRoot, { allowNodeModules, allowTarget });

  const copied = [];
  for (const file of candidates) {
    if (!includes.some((r) => r.re.test(file.relPath))) continue;
    if (negations.some((re) => re.test(file.relPath))) continue;
    try {
      const { absPath: safeSrc, relPath } = assertPathInside(file.relPath, resolvedRoot);
      const { absPath: safeDst } = assertPathInside(relPath, targetWorktree);
      if (fs.existsSync(safeDst)) continue; // 不覆盖 worktree 已有文件
      fs.mkdirSync(path.dirname(safeDst), { recursive: true });
      fs.copyFileSync(safeSrc, safeDst);
      copied.push(relPath);
    } catch {
      // catch-ok: 越界、符号链接或非法 .worktreeinclude 路径规则安全跳过，防止异常扩散
    }
  }
  return copied;
}

const WORKTREE_DEP_MAX_LINKS = 32;

function discoverDependencyDirs(projectRoot) {
  const rootAbs = path.resolve(projectRoot);
  const found = [];
  const checkAndPush = (relDir) => {
    if (found.length >= WORKTREE_DEP_MAX_LINKS) return;
    const abs = path.join(rootAbs, relDir);
    try {
      const stat = fs.lstatSync(abs);
      if (stat.isDirectory() && !stat.isSymbolicLink()) {
        found.push(relDir.replaceAll("\\", "/"));
      }
    } catch {
      // catch-ok: 依赖目录不存在时跳过
    }
  };
  checkAndPush("node_modules");
  let topEntries = [];
  try {
    topEntries = fs.readdirSync(rootAbs, { withFileTypes: true });
  } catch {
    // catch-ok: 无法列出主仓顶层目录时仅检查根 node_modules
    return found;
  }
  for (const entry of topEntries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "target") continue;
    checkAndPush(path.join(entry.name, "node_modules"));
    if (entry.name === "packages" || entry.name === "apps" || entry.name === "services") {
      try {
        for (const sub of fs.readdirSync(path.join(rootAbs, entry.name), { withFileTypes: true })) {
          if (!sub.isDirectory() || sub.isSymbolicLink() || sub.name.startsWith(".")) continue;
          checkAndPush(path.join(entry.name, sub.name, "node_modules"));
        }
      } catch {
        // catch-ok: 子包目录不可读时安全跳过
      }
    }
  }
  return found;
}

async function appendExcludeRulesToWorktreeGit(execImpl, targetWorktree, relDirs) {
  if (!relDirs.length) return;
  try {
    const excludePathRes = await execGitAllowExit(execImpl, ["rev-parse", "--git-path", "info/exclude"], targetWorktree);
    if (excludePathRes.code !== 0 || !excludePathRes.stdout.trim()) return;
    const rawExclude = excludePathRes.stdout.trim();
    const excludeFile = path.isAbsolute(rawExclude) ? rawExclude : path.resolve(targetWorktree, rawExclude);
    fs.mkdirSync(path.dirname(excludeFile), { recursive: true });
    const existing = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, "utf8") : "";
    const existingLines = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
    const additions = [];
    for (const rel of relDirs) {
      // POSIX 上 symlink（mode 120000）不会被末尾带 / 的 git ignore 规则匹配，必须写入无斜杠规则
      const cleanRel = String(rel ?? "").replaceAll("\\", "/").replace(/\/+$/, "");
      if (!cleanRel) continue;
      if (!existingLines.has(cleanRel) && !existingLines.has(`/${cleanRel}`)) {
        additions.push(cleanRel);
        existingLines.add(cleanRel);
      }
    }
    if (additions.length === 0) return;
    const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
    fs.appendFileSync(excludeFile, `${prefix}${additions.join("\n")}\n`, "utf8");
  } catch {
    // catch-ok: 追加 worktree 依赖排除规则失败不影响主流程
  }
}

/**
 * 在新 worktree 内为主仓已安装的 `node_modules`（含一级子包）创建只读目录 junction/symlink，
 * 避免 Worker 在隔离 worktree 内执行测试/类型检查时因缺少依赖而全部失败，并自动加入 git exclude。
 */
export async function linkWorktreeDependencies(projectRoot, targetWorktree, options = {}) {
  const execImpl = options.execImpl ?? execFile;
  const resolvedRoot = path.resolve(projectRoot);
  const resolvedWt = path.resolve(targetWorktree);
  const candidates = discoverDependencyDirs(resolvedRoot);
  if (candidates.length === 0) return [];
  const linked = [];
  const linkType = process.platform === "win32" ? "junction" : "dir";
  for (const relDir of candidates) {
    const srcAbs = path.join(resolvedRoot, relDir);
    const dstAbs = path.join(resolvedWt, relDir);
    const dstParent = path.dirname(dstAbs);
    if (!fs.existsSync(dstParent)) continue;
    try {
      fs.lstatSync(dstAbs);
      continue; // 已存在目录或链接，不覆盖
    } catch {
      // catch-ok: 目标路径尚不存在时继续创建依赖链接
    }
    try {
      fs.symlinkSync(srcAbs, dstAbs, linkType);
      linked.push(relDir);
    } catch {
      // catch-ok: 平台权限受限无法创建依赖链接时静默跳过，不阻断 worktree 创建
    }
  }
  if (linked.length > 0) {
    await appendExcludeRulesToWorktreeGit(execImpl, resolvedWt, linked);
  }
  return linked;
}

function unlinkWorktreeDependencyLinks(targetWorktree) {
  if (!targetWorktree || !fs.existsSync(targetWorktree)) return;
  const tryUnlink = (dirPath) => {
    try {
      const stat = fs.lstatSync(dirPath);
      if (stat.isSymbolicLink()) {
        fs.unlinkSync(dirPath);
      }
    } catch {
      // catch-ok: 依赖链接不存在或已被移除时跳过
    }
  };
  tryUnlink(path.join(targetWorktree, "node_modules"));
  try {
    for (const entry of fs.readdirSync(targetWorktree, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "target") continue;
      tryUnlink(path.join(targetWorktree, entry.name, "node_modules"));
      if (entry.name === "packages" || entry.name === "apps" || entry.name === "services") {
        try {
          for (const sub of fs.readdirSync(path.join(targetWorktree, entry.name), { withFileTypes: true })) {
            if (!sub.isDirectory() || sub.isSymbolicLink() || sub.name.startsWith(".")) continue;
            tryUnlink(path.join(targetWorktree, entry.name, sub.name, "node_modules"));
          }
        } catch {
          // catch-ok: 遍历子包目录失败时安全忽略
        }
      }
    }
  } catch {
    // catch-ok: 遍历 worktree 清理依赖链接失败不影响后续目录移除
  }
}

/**
 * 创建隔离 Git Worktree（严格校验分支名防 `-` 选项注入 + `.worktreeinclude` 同步 + 依赖目录共享链接）。
 */
export async function createWorktree(projectRoot, id, options = {}) {
  const execImpl = options.execImpl ?? execFile;
  const target = worktreePath(projectRoot, id);
  const reuseExisting = options.reuseExisting === true;
  const hasBranch =
    options.branch !== undefined && options.branch !== null && String(options.branch) !== "";
  const branch = hasBranch ? validateGitBranchName(options.branch) : null;
  fs.mkdirSync(path.dirname(target), { recursive: true });

  let reused = false;
  if (reuseExisting && fs.existsSync(target) && (await isGitRepository(target, { execImpl }))) {
    if (branch) {
      const headRef = await execGitAllowExit(execImpl, ["rev-parse", "--abbrev-ref", "HEAD"], target);
      if (headRef.code === 0 && headRef.stdout.trim() !== branch) {
        const branchExists = await execGitAllowExit(
          execImpl,
          ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
          projectRoot
        );
        if (branchExists.code === 0) {
          await execGit(execImpl, ["checkout", branch], target);
        } else {
          await execGit(execImpl, ["checkout", "-b", branch], target);
        }
      }
    }
    reused = true;
  }

  if (!reused) {
    let args;
    if (branch) {
      if (reuseExisting) {
        await execGitAllowExit(execImpl, ["worktree", "prune"], projectRoot);
        const branchExists = await execGitAllowExit(
          execImpl,
          ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
          projectRoot
        );
        args =
          branchExists.code === 0
            ? ["worktree", "add", target, branch]
            : ["worktree", "add", "-b", branch, target];
      } else {
        args = ["worktree", "add", "-b", branch, target];
      }
    } else {
      args = ["worktree", "add", "--detach", target];
    }

    await execGit(execImpl, args, projectRoot);
  }

  if (options.includeSync) {
    syncWorktreeIncludes(projectRoot, target);
  }
  if (options.linkDependencies !== false) {
    await linkWorktreeDependencies(projectRoot, target, { execImpl });
  }
  ensureGitInfoExcludeRules(target, { ownPackageRoot: options.ownPackageRoot ?? OWN_PACKAGE_ROOT });
  return target;
}

/**
 * 检查 worktree 是否存在未提交修改或未跟踪文件。
 */
export async function inspectWorktreeDirty(targetWorktree, options = {}) {
  const execImpl = options.execImpl ?? execFile;
  try {
    const status = await execGit(execImpl, ["status", "--porcelain"], targetWorktree);
    const lines = status.stdout.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const files = lines.map((l) => l.slice(3).trim());
    const untracked = lines.filter((l) => l.startsWith("??")).length;
    const modified = lines.length - untracked;
    return {
      isRepo: true,
      dirty: lines.length > 0,
      modified,
      untracked,
      files
    };
  } catch {
    return {
      isRepo: false,
      dirty: false,
      modified: 0,
      untracked: 0,
      files: []
    };
  }
}

export async function removeWorktree(projectRoot, id, options = {}) {
  const execImpl = options.execImpl ?? execFile;
  const worktreesDir = resolveProjectRuntimeDir(projectRoot, { defaultSubdir: "worktrees" });
  const target = worktreePath(projectRoot, id);
  const checked = assertPathInside(target, worktreesDir);
  const realWorktreesDir = assertPathInside(worktreesDir, worktreesDir).realPath;
  if (
    !checked.relPath ||
    checked.relPath === "." ||
    checked.relPath.includes("/") ||
    checked.relPath.includes("\\") ||
    checked.realPath === realWorktreesDir
  ) {
    throw new Error(`Refusing to remove path outside worktrees directory: ${target}`);
  }
  // 删除 worktree 前先安全解除依赖目录 junction/symlink，杜绝任何跟随删除主仓依赖的可能
  unlinkWorktreeDependencyLinks(target);
  let gitRemoveErr = null;
  let fsRemoveErr = null;
  try {
    await execGit(execImpl, ["worktree", "remove", "--force", target], projectRoot);
  } catch (err) {
    gitRemoveErr = err instanceof Error ? err : new Error(String(err));
  }
  if (fs.existsSync(target)) {
    try {
      fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch (err) {
      fsRemoveErr = err instanceof Error ? err : new Error(String(err));
    }
  }
  const stillExists = fs.existsSync(target);
  if (stillExists) {
    const detail = fsRemoveErr?.message || gitRemoveErr?.message || "target directory still exists";
    console.warn(`[sandbox/worktree] Failed to remove worktree (${target}): ${detail}`);
    if (options.strict) {
      throw new Error(`Failed to remove worktree (${target}): ${detail}`);
    }
  }
  if (options.branch) {
    try {
      const safeBranch = validateGitBranchName(options.branch);
      await execGitAllowExit(execImpl, ["branch", "-d", safeBranch], projectRoot);
    } catch {
      // catch-ok: 分支不存在或尚未合入时跳过删除，保留未合并提交
    }
  }
  return {
    removed: !stillExists,
    ...(stillExists ? { error: fsRemoveErr?.message || gitRemoveErr?.message || "worktree directory remained" } : {})
  };
}

export async function prepareWorktreeSandbox(projectRoot, id, options = {}) {
  try {
    const isRepo = await isGitRepository(projectRoot, options);
    if (!isRepo) return null;
    return await createWorktree(projectRoot, id, options);
  } catch {
    return null;
  }
}

function resolveWorktreeTarget(projectRoot, targetOrId) {
  const resolvedRoot = path.resolve(projectRoot);
  const raw = String(targetOrId ?? "").trim();
  if (!raw) throw new Error("worktree id or path is required");
  if (path.isAbsolute(raw)) return path.resolve(raw);
  const byId = worktreePath(resolvedRoot, raw);
  if (fs.existsSync(byId)) return byId;
  const byRel = path.resolve(resolvedRoot, raw);
  if (fs.existsSync(byRel)) return byRel;
  return byId;
}

function parseNumstatMap(stdout) {
  const map = new Map();
  for (const line of String(stdout ?? "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const insertions = parts[0] === "-" ? 0 : Number.parseInt(parts[0], 10) || 0;
    const deletions = parts[1] === "-" ? 0 : Number.parseInt(parts[1], 10) || 0;
    const filePath = parts.slice(2).join("\t").trim();
    if (filePath) map.set(filePath, { insertions, deletions });
  }
  return map;
}

function parseNameStatusMap(stdout) {
  const map = new Map();
  const statusMap = { A: "added", M: "modified", D: "deleted", R: "renamed", C: "added", T: "modified" };
  for (const line of String(stdout ?? "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 2) continue;
    const code = parts[0].trim().charAt(0).toUpperCase();
    const filePath = parts[parts.length - 1].trim();
    if (filePath) map.set(filePath, statusMap[code] ?? "modified");
  }
  return map;
}

function addDiffEntries(targetMap, numstatOut, nameStatusOut, sourceFlag) {
  const nums = parseNumstatMap(numstatOut);
  const statuses = parseNameStatusMap(nameStatusOut);
  for (const filePath of new Set([...nums.keys(), ...statuses.keys()])) {
    const prev = targetMap.get(filePath) ?? {
      path: filePath,
      status: statuses.get(filePath) ?? "modified",
      insertions: 0,
      deletions: 0,
      committed: false,
      working: false
    };
    const stat = nums.get(filePath);
    if (stat) {
      prev.insertions += stat.insertions;
      prev.deletions += stat.deletions;
    }
    if (statuses.has(filePath)) prev.status = statuses.get(filePath);
    prev[sourceFlag] = true;
    targetMap.set(filePath, prev);
  }
}

function formatUntrackedDiffPreview(targetWorktree, relPath) {
  try {
    const { absPath } = assertPathInside(relPath, targetWorktree);
    const stat = fs.statSync(absPath);
    if (!stat.isFile() || stat.size > 64 * 1024) {
      return `diff --git a/${relPath} b/${relPath}\nnew file (${stat.size} bytes)\n`;
    }
    const content = fs.readFileSync(absPath, "utf8");
    const lines = content.split(/\r?\n/);
    const body = lines.map((l) => `+${l}`).join("\n");
    return `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${lines.length} @@\n${body}\n`;
  } catch (err) {
    return `diff --git a/${relPath} b/${relPath}\n[untracked preview unavailable: ${err instanceof Error ? err.message : String(err)}]\n`;
  }
}

/**
 * 采集指定 Worktree 相对基线分支的已提交变更、工作区未提交修改与未跟踪文件差异摘要。
 */
export async function diffWorktree(projectRoot, targetOrId, options = {}) {
  const execImpl = options.execImpl ?? execFile;
  const resolvedRoot = path.resolve(projectRoot);
  const targetWorktree = resolveWorktreeTarget(resolvedRoot, targetOrId);
  if (!fs.existsSync(targetWorktree)) {
    throw new Error(`Worktree not found: ${targetWorktree}`);
  }
  if (!(await isGitRepository(targetWorktree, { execImpl }))) {
    throw new Error(`Not a git worktree: ${targetWorktree}`);
  }

  const headSha = (await execGit(execImpl, ["rev-parse", "HEAD"], targetWorktree)).stdout.trim();
  const rawBranch = (await execGit(execImpl, ["rev-parse", "--abbrev-ref", "HEAD"], targetWorktree)).stdout.trim();
  const branch = rawBranch && rawBranch !== "HEAD" ? rawBranch : null;

  const baseRef = options.baseBranch
    ? validateGitBranchName(options.baseBranch)
    : options.baseRef && options.baseRef !== "HEAD"
      ? validateGitBranchName(options.baseRef)
      : "HEAD";
  let baseSha = null;
  try {
    baseSha = (await execGit(execImpl, ["rev-parse", "--verify", baseRef], resolvedRoot)).stdout.trim();
  } catch (err) {
    void err;
    baseSha = null;
  }

  let aheadCommits = 0;
  if (baseSha && headSha && baseSha !== headSha) {
    const revList = await execGitAllowExit(execImpl, ["rev-list", "--count", `${baseSha}..${headSha}`], resolvedRoot);
    if (revList.code === 0) {
      aheadCommits = Number.parseInt(revList.stdout.trim(), 10) || 0;
    }
  }

  const fileMap = new Map();
  const patchParts = [];
  const statParts = [];

  if (baseSha && aheadCommits > 0) {
    const [numRes, nameRes, diffRes, statRes] = await Promise.all([
      execGit(execImpl, ["diff", "--numstat", `${baseSha}...${headSha}`], resolvedRoot),
      execGit(execImpl, ["diff", "--name-status", `${baseSha}...${headSha}`], resolvedRoot),
      execGit(execImpl, ["diff", `${baseSha}...${headSha}`], resolvedRoot),
      execGit(execImpl, ["diff", "--stat", `${baseSha}...${headSha}`], resolvedRoot)
    ]);
    addDiffEntries(fileMap, numRes.stdout, nameRes.stdout, "committed");
    if (diffRes.stdout.trim()) patchParts.push(diffRes.stdout);
    if (statRes.stdout.trim()) statParts.push(statRes.stdout.trim());
  }

  const porcelainRes = await execGit(
    execImpl,
    ["-c", "core.quotepath=false", "status", "--porcelain", "-uall", "-z"],
    targetWorktree
  );
  const statusRecords = porcelainRes.stdout.split("\0");
  const statusEntries = [];
  for (let i = 0; i < statusRecords.length; i += 1) {
    const record = statusRecords[i];
    if (!record || record.length < 4) continue;
    const xy = record.slice(0, 2);
    const rel = record.slice(3);
    if (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") {
      // -z 格式下 rename/copy 紧跟第二个 NUL 分隔的源路径，跳过避免重复计入变更条目
      i += 1;
    }
    statusEntries.push({ xy, rel });
  }
  const untrackedFiles = [];
  let hasTrackedWorkingChanges = false;
  for (const entry of statusEntries) {
    if (entry.xy === "??") {
      if (entry.rel) untrackedFiles.push(entry.rel);
    } else {
      hasTrackedWorkingChanges = true;
    }
  }

  if (hasTrackedWorkingChanges) {
    const [numRes, nameRes, diffRes, statRes] = await Promise.all([
      execGit(execImpl, ["diff", "--numstat", "HEAD"], targetWorktree),
      execGit(execImpl, ["diff", "--name-status", "HEAD"], targetWorktree),
      execGit(execImpl, ["diff", "HEAD"], targetWorktree),
      execGit(execImpl, ["diff", "--stat", "HEAD"], targetWorktree)
    ]);
    addDiffEntries(fileMap, numRes.stdout, nameRes.stdout, "working");
    if (diffRes.stdout.trim()) patchParts.push(diffRes.stdout);
    if (statRes.stdout.trim()) statParts.push(statRes.stdout.trim());
  }

  for (const rel of untrackedFiles) {
    if (!fileMap.has(rel)) {
      fileMap.set(rel, {
        path: rel,
        status: "untracked",
        insertions: 0,
        deletions: 0,
        committed: false,
        working: true
      });
    }
    patchParts.push(formatUntrackedDiffPreview(targetWorktree, rel));
  }

  const files = [...fileMap.values()].sort((a, b) => a.path.localeCompare(b.path));
  const totalIns = files.reduce((sum, f) => sum + f.insertions, 0);
  const totalDel = files.reduce((sum, f) => sum + f.deletions, 0);
  const dirty = statusEntries.length > 0;
  const hasChanges = dirty || aheadCommits > 0 || files.length > 0;
  let patch = patchParts.join("\n");
  if (patch.length > MAX_DIFF_PATCH_CHARS) {
    patch = `${patch.slice(0, MAX_DIFF_PATCH_CHARS)}\n... [diff truncated at ${MAX_DIFF_PATCH_CHARS} chars]`;
  }

  const summary = !hasChanges
    ? "No changes"
    : `${files.length} file(s) changed (+${totalIns}/-${totalDel})${untrackedFiles.length ? `, ${untrackedFiles.length} untracked` : ""}${aheadCommits > 0 ? `, ${aheadCommits} commit(s) ahead` : ""}`;

  return {
    ok: true,
    worktreePath: targetWorktree,
    branch,
    baseRef,
    baseSha,
    headSha,
    dirty,
    modified: statusEntries.length - untrackedFiles.length,
    untracked: untrackedFiles.length,
    aheadCommits,
    hasChanges,
    files,
    untrackedFiles,
    stat: statParts.join("\n"),
    patch,
    summary
  };
}

function parseModernMergeTreeConflicts(stdout) {
  const lines = String(stdout ?? "").split(/\r?\n/);
  const conflictedSet = new Set();
  const conflicts = [];
  for (const line of lines) {
    const stageMatch = /^\d{6}\s+[0-9a-f]+\s+[123]\t(.+)$/.exec(line);
    if (stageMatch) {
      conflictedSet.add(stageMatch[1].trim());
      continue;
    }
    if (line.startsWith("CONFLICT")) {
      conflicts.push(line.trim());
      const inMatch = /Merge conflict in (.+)$/.exec(line) ?? /in (.+)$/.exec(line);
      if (inMatch?.[1]) conflictedSet.add(inMatch[1].trim());
    }
  }
  return { conflictedFiles: [...conflictedSet], conflicts };
}

async function runMergeTreePrecheck(execImpl, projectRoot, targetRef, sourceRef) {
  const modern = await execGitAllowExit(execImpl, ["merge-tree", "--write-tree", targetRef, sourceRef], projectRoot);
  const combinedErr = `${modern.stderr}\n${modern.stdout}`;
  const unsupportedWriteTree =
    modern.code > 1 && /(?:unknown|unrecognized)\s+option|usage:\s+git\s+merge-tree/i.test(combinedErr);

  if (!unsupportedWriteTree) {
    if (modern.code === 0) {
      const treeSha = modern.stdout.split(/\r?\n/)[0]?.trim() || null;
      return { ok: true, treeSha, conflictedFiles: [], conflicts: [] };
    }
    const parsed = parseModernMergeTreeConflicts(modern.stdout);
    const conflicts = parsed.conflicts.length > 0
      ? parsed.conflicts
      : [modern.stderr.trim() || modern.stdout.trim() || "git merge-tree conflict"].filter(Boolean);
    return { ok: false, treeSha: null, conflictedFiles: parsed.conflictedFiles, conflicts };
  }

  // 旧版 Git 回退：三方 merge-base + git merge-tree <base> <target> <source>
  const baseRes = await execGitAllowExit(execImpl, ["merge-base", targetRef, sourceRef], projectRoot);
  if (baseRes.code !== 0 || !baseRes.stdout.trim()) {
    return { ok: false, treeSha: null, conflictedFiles: [], conflicts: ["Unable to compute merge-base for conflict precheck"] };
  }
  const baseSha = baseRes.stdout.trim();
  const legacy = await execGitAllowExit(execImpl, ["merge-tree", baseSha, targetRef, sourceRef], projectRoot);
  const conflictLines = legacy.stdout
    .split(/\r?\n/)
    .filter((l) => /^(?:changed in both|added in both|removed in both|<<<<<<<)/.test(l));
  if (legacy.code !== 0 || conflictLines.length > 0) {
    return {
      ok: false,
      treeSha: null,
      conflictedFiles: [],
      conflicts: conflictLines.length > 0 ? conflictLines : ["git merge-tree reported conflicts"]
    };
  }
  return { ok: true, treeSha: null, conflictedFiles: [], conflicts: [] };
}

async function buildEphemeralDirtyCommit(execImpl, targetWorktree, commitMessage) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-wt-precheck-"));
  const tempIndex = path.join(tmpDir, "index");
  try {
    const headSha = (await execGit(execImpl, ["rev-parse", "HEAD"], targetWorktree)).stdout.trim();
    const env = { GIT_INDEX_FILE: tempIndex };
    await execGit(execImpl, ["read-tree", headSha], targetWorktree, env);
    await execGit(execImpl, ["add", "-A"], targetWorktree, env);
    const treeSha = (await execGit(execImpl, ["write-tree"], targetWorktree, env)).stdout.trim();
    const commitSha = (await execGit(execImpl, ["commit-tree", treeSha, "-p", headSha, "-m", commitMessage], targetWorktree, env)).stdout.trim();
    return commitSha;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function execGitRawAllowExit(execImpl, args, cwd, extraEnv) {
  return new Promise((resolve) => {
    const opts = {
      cwd,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
      encoding: "buffer",
      ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {})
    };
    execImpl("git", args, opts, (error, stdout, stderr) => {
      const code = error
        ? (typeof error.code === "number" ? error.code : Number.isInteger(error.status) ? error.status : 1)
        : 0;
      const outBuf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout ?? ""), "utf8");
      const errStr = Buffer.isBuffer(stderr) ? stderr.toString("utf8") : String(stderr ?? "");
      resolve({ code, stdout: outBuf, stderr: errStr });
    });
  });
}

function parseConflictHunks(mergedText, { maxHunksPerFile = 6, maxSnippetChars = 4000 } = {}) {
  const lines = String(mergedText ?? "").split(/\r?\n/);
  const hunks = [];
  let hunkCount = 0;
  let remainingChars = Math.max(0, Number.isFinite(maxSnippetChars) ? maxSnippetChars : 4000);
  const hunkCap = Math.max(0, Number.isFinite(maxHunksPerFile) ? maxHunksPerFile : 6);
  let startIdx = -1;
  let depth = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^<{7}(?:\s|$)/.test(line)) {
      if (depth === 0) startIdx = i;
      depth += 1;
    } else if (/^>{7}(?:\s|$)/.test(line) && depth > 0) {
      depth -= 1;
      if (depth === 0 && startIdx >= 0) {
        hunkCount += 1;
        if (hunks.length < hunkCap && remainingChars > 0) {
          let snippet = lines.slice(startIdx, i + 1).join("\n");
          if (snippet.length > remainingChars) {
            const suffix = "\n... [truncated]";
            snippet = remainingChars > suffix.length
              ? `${snippet.slice(0, remainingChars - suffix.length)}${suffix}`
              : snippet.slice(0, remainingChars);
          }
          remainingChars -= snippet.length;
          hunks.push({ startLine: startIdx + 1, endLine: i + 1, snippet });
        }
        startIdx = -1;
      }
    }
  }
  return { hunkCount, hunks };
}

async function readGitBlob(execImpl, repoRoot, ref, relPath) {
  if (!ref) return { exists: false, buffer: Buffer.alloc(0) };
  const posixRel = String(relPath ?? "").replaceAll("\\", "/");
  const res = await execGitRawAllowExit(execImpl, ["show", `${ref}:${posixRel}`], repoRoot);
  return res.code === 0 ? { exists: true, buffer: res.stdout } : { exists: false, buffer: Buffer.alloc(0) };
}

async function inspectSingleFileConflict(execImpl, resolvedRoot, {
  baseSha,
  targetBranch,
  sourceBranch,
  sourceRef,
  relPath,
  maxHunksPerFile,
  maxSnippetChars
}) {
  const sourceLabel = sourceBranch ?? sourceRef.slice(0, 8);
  try {
    const [baseBlob, oursBlob, theirsBlob] = await Promise.all([
      readGitBlob(execImpl, resolvedRoot, baseSha, relPath),
      readGitBlob(execImpl, resolvedRoot, targetBranch, relPath),
      readGitBlob(execImpl, resolvedRoot, sourceRef, relPath)
    ]);
    const conflictType =
      !baseBlob.exists && oursBlob.exists && theirsBlob.exists
        ? "add-add"
        : baseBlob.exists && oursBlob.exists !== theirsBlob.exists
          ? "modify-delete"
          : "both-modified";
    if (baseBlob.buffer.includes(0) || oursBlob.buffer.includes(0) || theirsBlob.buffer.includes(0)) {
      return { path: relPath, conflictType, hunkCount: 0, hunks: [], note: "binary or non-text conflict" };
    }
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-wt-conflict-"));
    try {
      const baseFile = path.join(tmpDir, "base");
      const oursFile = path.join(tmpDir, "ours");
      const theirsFile = path.join(tmpDir, "theirs");
      fs.writeFileSync(baseFile, baseBlob.buffer);
      fs.writeFileSync(oursFile, oursBlob.buffer);
      fs.writeFileSync(theirsFile, theirsBlob.buffer);
      const mergeRes = await execGitRawAllowExit(
        execImpl,
        ["merge-file", "-p", "-L", targetBranch, "-L", "base", "-L", sourceLabel, oursFile, baseFile, theirsFile],
        resolvedRoot
      );
      if (mergeRes.code < 0 || mergeRes.code > 127) {
        return { path: relPath, conflictType, hunkCount: 0, hunks: [], note: "binary or non-text conflict" };
      }
      const parsed = parseConflictHunks(mergeRes.stdout.toString("utf8"), { maxHunksPerFile, maxSnippetChars });
      const note = parsed.hunkCount === 0 && conflictType === "modify-delete"
        ? (oursBlob.exists
            ? `deleted on ${sourceLabel}, modified on ${targetBranch}`
            : `deleted on ${targetBranch}, modified on ${sourceLabel}`)
        : undefined;
      return { path: relPath, conflictType, hunkCount: parsed.hunkCount, hunks: parsed.hunks, ...(note ? { note } : {}) };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  } catch {
    // catch-ok: 单文件三方冲突解析失败时降级为非文本摘要，保证其余冲突文件继续诊断
    return { path: relPath, conflictType: "both-modified", hunkCount: 0, hunks: [], note: "binary or non-text conflict" };
  }
}

async function inspectPrecheckedConflicts(execImpl, resolvedRoot, {
  targetBranch,
  sourceBranch,
  precheckSourceRef,
  precheck,
  maxFiles = 10,
  maxHunksPerFile = 6,
  maxSnippetChars = 4000
}) {
  const baseRes = await execGitAllowExit(execImpl, ["merge-base", targetBranch, precheckSourceRef], resolvedRoot);
  const baseSha = baseRes.code === 0 && baseRes.stdout.trim() ? baseRes.stdout.trim() : null;
  const fileLimit = Math.max(0, Number.isFinite(maxFiles) ? maxFiles : 10);
  const fileDetails = [];
  for (const relPath of precheck.conflictedFiles.slice(0, fileLimit)) {
    fileDetails.push(
      await inspectSingleFileConflict(execImpl, resolvedRoot, {
        baseSha,
        targetBranch,
        sourceBranch,
        sourceRef: precheckSourceRef,
        relPath,
        maxHunksPerFile,
        maxSnippetChars
      })
    );
  }
  return {
    ok: true,
    hasConflicts: true,
    targetBranch,
    sourceBranch,
    baseSha,
    conflictedFiles: precheck.conflictedFiles,
    conflicts: precheck.conflicts.slice(0, 20),
    fileDetails
  };
}

async function resolveWorktreeRefs(execImpl, resolvedRoot, opts = {}) {
  const targetWorktree = opts.worktreePath
    ? path.resolve(opts.worktreePath)
    : opts.id
      ? worktreePath(resolvedRoot, opts.id)
      : null;

  let sourceBranch = opts.branch ? validateGitBranchName(opts.branch) : null;
  let sourceHeadSha = null;
  if (targetWorktree && fs.existsSync(targetWorktree)) {
    const rawWtBranch = (await execGit(execImpl, ["rev-parse", "--abbrev-ref", "HEAD"], targetWorktree)).stdout.trim();
    if (!sourceBranch && rawWtBranch && rawWtBranch !== "HEAD") {
      sourceBranch = validateGitBranchName(rawWtBranch);
    }
    sourceHeadSha = (await execGit(execImpl, ["rev-parse", "HEAD"], targetWorktree)).stdout.trim();
  }

  if (!sourceBranch && !sourceHeadSha) {
    throw new Error("mergeWorktreeBranch requires branch, id, or worktreePath");
  }

  const currentRootBranch = (await execGit(execImpl, ["rev-parse", "--abbrev-ref", "HEAD"], resolvedRoot)).stdout.trim();
  const targetBranch = opts.targetBranch
    ? validateGitBranchName(opts.targetBranch)
    : currentRootBranch && currentRootBranch !== "HEAD"
      ? currentRootBranch
      : "HEAD";

  return {
    targetWorktree,
    sourceBranch,
    sourceHeadSha,
    currentRootBranch,
    targetBranch,
    sourceRef: sourceBranch ?? sourceHeadSha
  };
}

/**
 * 无副作用检查 Worktree 分支与目标分支的合并冲突，并提取三方冲突 hunk 明细（不修改主分支或 worktree）。
 */
export async function inspectMergeConflicts(projectRoot, {
  id,
  worktreePath: wtPath,
  branch,
  targetBranch: rawTargetBranch,
  autoCommit = true,
  maxFiles = 10,
  maxHunksPerFile = 6,
  maxSnippetChars = 4000,
  execImpl = execFile
} = {}) {
  const resolvedRoot = path.resolve(projectRoot);
  if (!(await isGitRepository(resolvedRoot, { execImpl }))) {
    throw new Error(`Not a git repository: ${resolvedRoot}`);
  }
  const { targetWorktree, sourceBranch, targetBranch, sourceRef } = await resolveWorktreeRefs(execImpl, resolvedRoot, {
    id,
    worktreePath: wtPath,
    branch,
    targetBranch: rawTargetBranch
  });

  let precheckSourceRef = sourceRef;
  if (autoCommit && targetWorktree && fs.existsSync(targetWorktree)) {
    const dirtyInfo = await inspectWorktreeDirty(targetWorktree, { execImpl });
    if (dirtyInfo.dirty) {
      precheckSourceRef = await buildEphemeralDirtyCommit(execImpl, targetWorktree, "chore(swarm): ephemeral conflict inspection");
    }
  }

  const precheck = await runMergeTreePrecheck(execImpl, resolvedRoot, targetBranch, precheckSourceRef);
  if (precheck.ok) {
    return { ok: true, hasConflicts: false, targetBranch, sourceBranch, baseSha: null, conflictedFiles: [], conflicts: [], fileDetails: [] };
  }
  return await inspectPrecheckedConflicts(execImpl, resolvedRoot, {
    targetBranch,
    sourceBranch,
    precheckSourceRef,
    precheck,
    maxFiles,
    maxHunksPerFile,
    maxSnippetChars
  });
}

/**
 * 将目标分支安全同步进隔离 Worktree（先做无副作用 `merge-tree` 冲突预检，冲突时绝不脏化或半 rebase worktree）。
 */
export async function syncWorktreeBranch(projectRoot, {
  id,
  worktreePath: wtPath,
  branch,
  targetBranch: rawTargetBranch,
  strategy = "rebase",
  autoCommit = true,
  commitMessage,
  execImpl = execFile
} = {}) {
  if (strategy !== "rebase" && strategy !== "merge") {
    throw new Error(`Invalid sync strategy "${String(strategy)}": expected "rebase" or "merge"`);
  }
  const resolvedRoot = path.resolve(projectRoot);
  if (!(await isGitRepository(resolvedRoot, { execImpl }))) {
    throw new Error(`Not a git repository: ${resolvedRoot}`);
  }
  const { targetWorktree, sourceBranch, targetBranch, sourceRef } = await resolveWorktreeRefs(execImpl, resolvedRoot, {
    id,
    worktreePath: wtPath,
    branch,
    targetBranch: rawTargetBranch
  });
  if (!targetWorktree || !fs.existsSync(targetWorktree)) {
    throw new Error("syncWorktreeBranch requires an existing worktreePath");
  }

  const message = String(commitMessage ?? `chore(swarm): checkpoint ${sourceBranch ?? "worktree"} before sync`).trim();
  const dirtyInfo = await inspectWorktreeDirty(targetWorktree, { execImpl });
  let precheckSourceRef = sourceRef;
  let needsAutoCommit = false;
  if (dirtyInfo.dirty) {
    if (!autoCommit) {
      return {
        ok: false,
        synced: false,
        conflicted: false,
        dirty: true,
        dirtyFiles: dirtyInfo.files,
        strategy,
        sourceBranch,
        targetBranch,
        error: "Worktree has uncommitted changes; commit them or pass autoCommit: true",
        summary: `Worktree has ${dirtyInfo.files.length} uncommitted file(s)`
      };
    }
    precheckSourceRef = await buildEphemeralDirtyCommit(execImpl, targetWorktree, message);
    needsAutoCommit = true;
  }

  const precheck = await runMergeTreePrecheck(execImpl, resolvedRoot, targetBranch, precheckSourceRef);
  if (!precheck.ok) {
    const inspection = await inspectPrecheckedConflicts(execImpl, resolvedRoot, {
      targetBranch,
      sourceBranch,
      precheckSourceRef,
      precheck
    });
    return {
      ok: false,
      synced: false,
      conflicted: true,
      strategy,
      sourceBranch,
      targetBranch,
      conflictedFiles: inspection.conflictedFiles,
      conflicts: inspection.conflicts,
      conflictDetails: inspection.fileDetails,
      error: `Sync conflict precheck failed: ${inspection.conflictedFiles.join(", ") || inspection.conflicts[0] || "conflicts detected"}`,
      summary: `Sync conflict precheck failed (${inspection.conflictedFiles.length || inspection.conflicts.length} conflict(s))`
    };
  }

  if (needsAutoCommit) {
    await execGit(execImpl, ["add", "-A"], targetWorktree);
    await execGit(execImpl, ["commit", "-m", message], targetWorktree);
  }

  const syncArgs = strategy === "rebase" ? ["rebase", targetBranch] : ["merge", "--no-edit", targetBranch];
  const syncRes = await execGitAllowExit(execImpl, syncArgs, targetWorktree);
  if (syncRes.code !== 0) {
    await execGitAllowExit(execImpl, [strategy, "--abort"], targetWorktree);
    const conflictText = syncRes.stderr.trim() || syncRes.stdout.trim() || `git ${strategy} failed`;
    return {
      ok: false,
      synced: false,
      conflicted: true,
      strategy,
      sourceBranch,
      targetBranch,
      conflictedFiles: precheck.conflictedFiles,
      conflicts: [conflictText],
      conflictDetails: [],
      error: `${strategy === "rebase" ? "Rebase" : "Merge"} sync with ${targetBranch} failed and was aborted cleanly`,
      summary: `${strategy === "rebase" ? "Rebase" : "Merge"} sync conflict with ${targetBranch} (aborted)`
    };
  }

  const headSha = (await execGit(execImpl, ["rev-parse", "HEAD"], targetWorktree)).stdout.trim();
  return {
    ok: true,
    synced: true,
    conflicted: false,
    strategy,
    sourceBranch,
    targetBranch,
    headSha,
    summary: `Synced ${sourceBranch ?? headSha.slice(0, 8)} with ${targetBranch} via ${strategy} (${headSha.slice(0, 8)})`
  };
}

/**
 * 安全合并 Worktree 分支到主分支：强制先执行 `git merge-tree` 无副作用冲突预检。
 * 支持 `mode: "merge" | "squash" | "ff-only"`、`dryRun` 预检及 `autoCommit` 临时提交。
 */
export async function mergeWorktreeBranch(projectRoot, branchOrOptions = {}, maybeOptions = {}) {
  const opts = typeof branchOrOptions === "string"
    ? { ...maybeOptions, branch: branchOrOptions }
    : (branchOrOptions ?? {});
  const execImpl = opts.execImpl ?? execFile;
  const resolvedRoot = path.resolve(projectRoot);
  if (!(await isGitRepository(resolvedRoot, { execImpl }))) {
    throw new Error(`Not a git repository: ${resolvedRoot}`);
  }

  let { targetWorktree, sourceBranch, sourceHeadSha, currentRootBranch, targetBranch, sourceRef } =
    await resolveWorktreeRefs(execImpl, resolvedRoot, opts);

  const dryRun = opts.dryRun === true;
  const autoCommit = opts.autoCommit === true;
  const mode =
    opts.mode === "squash" || opts.mode === "ff-only" || opts.mode === "rebase"
      ? opts.mode
      : "merge";
  const commitMessage = String(opts.commitMessage ?? `chore(swarm): merge ${sourceBranch ?? "worktree"}`).trim();

  let precheckSourceRef = sourceRef;
  let needsAutoCommit = false;
  if (targetWorktree && fs.existsSync(targetWorktree)) {
    const dirtyInfo = await inspectWorktreeDirty(targetWorktree, { execImpl });
    if (dirtyInfo.dirty) {
      if (!autoCommit) {
        return {
          ok: false,
          merged: false,
          dryRun,
          precheckPassed: false,
          conflicted: false,
          conflicts: [],
          conflictedFiles: [],
          dirty: true,
          dirtyFiles: dirtyInfo.files,
          sourceBranch,
          targetBranch,
          error: "Worktree has uncommitted changes; commit them or pass autoCommit: true",
          summary: `Worktree has ${dirtyInfo.files.length} uncommitted file(s)`
        };
      }
      // 无论是否 dryRun，先用无副作用临时 commit 做 merge-tree 冲突预检，避免冲突时污染 Worker 分支
      precheckSourceRef = await buildEphemeralDirtyCommit(execImpl, targetWorktree, commitMessage);
      needsAutoCommit = true;
    }
  }

  const precheck = await runMergeTreePrecheck(execImpl, resolvedRoot, targetBranch, precheckSourceRef);
  if (!precheck.ok) {
    let conflictDetails;
    try {
      const inspection = await inspectPrecheckedConflicts(execImpl, resolvedRoot, {
        targetBranch,
        sourceBranch,
        precheckSourceRef,
        precheck
      });
      conflictDetails = inspection.fileDetails;
    } catch {
      // catch-ok: 冲突详情解析失败不影响既有 merge-tree 冲突阻断返回值
    }
    return {
      ok: false,
      merged: false,
      dryRun,
      precheckPassed: false,
      conflicted: true,
      conflicts: precheck.conflicts.slice(0, 20),
      conflictedFiles: precheck.conflictedFiles,
      ...(conflictDetails ? { conflictDetails } : {}),
      sourceBranch,
      targetBranch,
      error: `Merge conflict precheck failed: ${precheck.conflictedFiles.join(", ") || precheck.conflicts[0] || "conflicts detected"}`,
      summary: `Conflict precheck failed (${precheck.conflictedFiles.length || precheck.conflicts.length} conflict(s))`
    };
  }

  if (dryRun) {
    return {
      ok: true,
      merged: false,
      dryRun: true,
      precheckPassed: true,
      conflicted: false,
      conflicts: [],
      conflictedFiles: [],
      treeSha: precheck.treeSha,
      mode,
      sourceBranch,
      targetBranch,
      summary: `Clean merge precheck passed (${sourceBranch ?? precheckSourceRef} -> ${targetBranch})`
    };
  }

  // 仅在冲突预检全部通过后，再将 worktree 脏改动真正提交到 Worker 分支
  if (needsAutoCommit && targetWorktree && fs.existsSync(targetWorktree)) {
    await execGit(execImpl, ["add", "-A"], targetWorktree);
    await execGit(execImpl, ["commit", "-m", commitMessage], targetWorktree);
    sourceHeadSha = (await execGit(execImpl, ["rev-parse", "HEAD"], targetWorktree)).stdout.trim();
    sourceRef = sourceBranch ?? sourceHeadSha;
  }

  if (opts.targetBranch && currentRootBranch !== targetBranch) {
    await execGit(execImpl, ["checkout", targetBranch], resolvedRoot);
  }

  if (mode === "squash") {
    await execGit(execImpl, ["merge", "--squash", sourceRef], resolvedRoot);
    const staged = await execGitAllowExit(execImpl, ["diff", "--cached", "--quiet"], resolvedRoot);
    if (staged.code === 1) {
      await execGit(execImpl, ["commit", "-m", commitMessage], resolvedRoot);
    }
  } else if (mode === "ff-only") {
    await execGit(execImpl, ["merge", "--ff-only", sourceRef], resolvedRoot);
  } else if (mode === "rebase") {
    if (!targetWorktree || !fs.existsSync(targetWorktree)) {
      throw new Error('mergeWorktreeBranch mode="rebase" requires an existing worktreePath');
    }
    const rebaseRes = await execGitAllowExit(execImpl, ["rebase", targetBranch], targetWorktree);
    if (rebaseRes.code !== 0) {
      await execGitAllowExit(execImpl, ["rebase", "--abort"], targetWorktree);
      return {
        ok: false,
        merged: false,
        dryRun: false,
        precheckPassed: true,
        conflicted: true,
        conflicts: [rebaseRes.stderr.trim() || rebaseRes.stdout.trim() || "git rebase failed"].filter(Boolean),
        conflictedFiles: [],
        mode,
        sourceBranch,
        targetBranch,
        error: `Rebase onto ${targetBranch} failed and was aborted cleanly`,
        summary: `Rebase conflict onto ${targetBranch} (aborted)`
      };
    }
    sourceHeadSha = (await execGit(execImpl, ["rev-parse", "HEAD"], targetWorktree)).stdout.trim();
    sourceRef = sourceBranch ?? sourceHeadSha;
    await execGit(execImpl, ["merge", "--ff-only", sourceRef], resolvedRoot);
  } else {
    await execGit(execImpl, ["merge", "--no-edit", "-m", commitMessage, sourceRef], resolvedRoot);
  }

  const mergeCommitSha = (await execGit(execImpl, ["rev-parse", "HEAD"], resolvedRoot)).stdout.trim();
  return {
    ok: true,
    merged: true,
    dryRun: false,
    precheckPassed: true,
    conflicted: false,
    conflicts: [],
    conflictedFiles: [],
    treeSha: precheck.treeSha,
    mergeCommitSha,
    mode,
    sourceBranch,
    targetBranch,
    summary: `Merged ${sourceBranch ?? sourceRef} into ${targetBranch} (${mergeCommitSha.slice(0, 8)})`
  };
}
