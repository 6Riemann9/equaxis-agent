import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { assertPathInside } from "./workspace-guard.mjs";

function execGit(execImpl, args, cwd) {
  return new Promise((resolve, reject) => {
    execImpl("git", args, { cwd, windowsHide: true }, (error, stdout, stderr) => {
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

export function worktreePath(projectRoot, id) {
  return path.join(
    path.resolve(projectRoot),
    ".pi",
    "runtime",
    "worktrees",
    String(id).replace(/[^A-Za-z0-9_.-]/g, "_")
  );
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
      // 越界、符号链接或恶意路径规则一律跳过，绝不报错扩散
    }
  }
  return copied;
}

/**
 * 创建隔离 Git Worktree（严格校验分支名防 `-` 选项注入 + `.worktreeinclude` 同步）。
 */
export async function createWorktree(projectRoot, id, options = {}) {
  const execImpl = options.execImpl ?? execFile;
  const target = worktreePath(projectRoot, id);
  fs.mkdirSync(path.dirname(target), { recursive: true });

  let args;
  if (options.branch !== undefined && options.branch !== null && String(options.branch) !== "") {
    const branch = String(options.branch).trim();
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
    args = ["worktree", "add", "-b", branch, target];
  } else {
    args = ["worktree", "add", "--detach", target];
  }

  await execGit(execImpl, args, projectRoot);

  if (options.includeSync) {
    syncWorktreeIncludes(projectRoot, target);
  }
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
  const target = worktreePath(projectRoot, id);
  try {
    await execGit(execImpl, ["worktree", "remove", "--force", target], projectRoot);
  } catch {
    // 尽力移除残余目录
  }
  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch {
    // ignore
  }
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
