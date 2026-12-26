/**
 * Task artifacts: what a teammate actually changed in its workspace.
 *
 * A task result is text; the deliverable is usually a file. This module
 * captures a before/after view of the workspace so a finished task can say
 * "2 added, 1 modified" and show a real diff instead of a claim.
 *
 * Design constraints:
 *   - bounded: snapshots cap the file count, and only small text files are
 *     copied into the baseline directory (a binary blob is listed, not copied)
 *   - no trust in paths: every artifact path is resolved and re-checked to be
 *     inside the workspace, so a symlink or "../" cannot escape on read
 *   - no git required: diffs are computed with a small LCS over lines, and
 *     large or binary files report a size change instead of a fake diff
 *
 * Layout: <rootDir>/artifacts/<taskId>/manifest.json + before/<relPath>
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertValidTaskId } from "./companion-store/records.mjs";

/** Directories that are never part of a teammate's deliverable. */
const IGNORED_DIRS = new Set([".git", "node_modules", ".next", "__pycache__", ".venv", "dist", "build"]);

export const SNAPSHOT_LIMITS = {
  maxFiles: 2000,
  maxBaselineBytes: 64 * 1024,
  maxDiffBytes: 256 * 1024,
  maxFingerprintHashBytes: 16 * 1024 * 1024,
  listedArtifacts: 200
};

function isTextName(relPath) {
  const ext = path.extname(relPath).toLowerCase();
  return new Set([
    ".txt", ".md", ".json", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".css", ".html",
    ".yml", ".yaml", ".toml", ".ini", ".cfg", ".sh", ".py", ".rb", ".go", ".rs", ".java",
    ".c", ".h", ".cpp", ".sql", ".env", ".log", ".csv", ".xml", ".svg"
  ]).has(ext);
}

/**
 * Snapshot a workspace: relative path -> { size, mtimeMs }.
 * Symlinks are recorded but never followed (a follow could escape the tree).
 */
export function snapshotWorkspace(workspaceDir, { maxFiles = SNAPSHOT_LIMITS.maxFiles } = {}) {
  const files = new Map();
  const root = path.resolve(workspaceDir);
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (files.size >= maxFiles) return;
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        walk(absolute);
        continue;
      }
      const relPath = path.relative(root, absolute).split(path.sep).join("/");
      try {
        const stat = fs.lstatSync(absolute);
        let mtimeNs = null;
        try {
          mtimeNs = String(fs.lstatSync(absolute, { bigint: true }).mtimeNs);
        } catch {
          // catch-ok: fallback to millisecond mtime when bigint lstat is unavailable
        }
        const record = {
          size: stat.size,
          mtimeMs: Math.floor(stat.mtimeMs),
          ...(mtimeNs ? { mtimeNs } : {}),
          symlink: entry.isSymbolicLink()
        };
        // Size+mtime alone misses a same-length edit written inside the same
        // millisecond, which a fast script can do. Small text files are already
        // read for the baseline, so hashing them costs little and makes the
        // manifest trustworthy.
        if (!record.symlink && stat.size <= SNAPSHOT_LIMITS.maxBaselineBytes && isTextName(relPath)) {
          try {
            record.hash = createHash("sha256").update(fs.readFileSync(absolute)).digest("hex").slice(0, 32);
          } catch {
            // catch-ok: 文本文件读取失败时回退使用 size+mtime 变更检测
          }
        }
        files.set(relPath, record);
      } catch {
        // catch-ok: 遍历工作区期间文件被并发删除或无权 lstat 时从快照跳过
      }
    }
  };
  walk(root);
  return files;
}

/** Copy small text files into the baseline dir so a real diff is possible. */
function copyBaseline(root, beforeDir, snapshot) {
  for (const [relPath, info] of snapshot) {
    if (info.symlink) continue;
    if (info.size > SNAPSHOT_LIMITS.maxBaselineBytes) continue;
    if (!isTextName(relPath)) continue;
    const source = path.join(root, relPath);
    const target = path.join(beforeDir, relPath);
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(source, target);
    } catch {
      // catch-ok: 不可读文件跳过内容备份但仍保留于清单元数据中
    }
  }
}

export function artifactDir(rootDir, taskId) {
  return path.join(rootDir, "artifacts", assertValidTaskId(taskId));
}

/**
 * Capture the pre-task state. Returns { files, takenAt } for later comparison;
 * the worker stores it next to the task so a crashed run leaves evidence.
 */
export function captureBaseline(rootDir, taskId, workspaceDir) {
  const dir = artifactDir(rootDir, taskId);
  const beforeDir = path.join(dir, "before");
  fs.rmSync(beforeDir, { recursive: true, force: true });
  fs.mkdirSync(beforeDir, { recursive: true });
  const snapshot = snapshotWorkspace(workspaceDir);
  copyBaseline(path.resolve(workspaceDir), beforeDir, snapshot);
  const record = { taskId, takenAt: new Date().toISOString(), files: [...snapshot.entries()] };
  fs.writeFileSync(path.join(dir, "baseline.json"), JSON.stringify(record), "utf8");
  return { dir, beforeDir, snapshot };
}

function readBigintMtimeNs(targetPath) {
  try {
    return String(fs.lstatSync(targetPath, { bigint: true }).mtimeNs);
  } catch {
    // catch-ok: bigint lstat 不可用时回退使用毫秒级 mtimeMs
    return null;
  }
}

/** 流式计算常规文件完整 SHA-256 摘要（超限返回 null，始终释放文件句柄防 Windows 锁冲突）。 */
function hashFileSha256(filePath, maxBytes = SNAPSHOT_LIMITS.maxFingerprintHashBytes) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, "r");
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    const hash = createHash("sha256");
    const buf = Buffer.allocUnsafe(64 * 1024);
    let totalRead = 0;
    while (true) {
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, null);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
      if (totalRead > maxBytes) return null;
      hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    }
    return hash.digest("hex");
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // catch-ok: 关闭只读摘要文件描述符时忽略句柄已释放错误
      }
    }
  }
}

/** 采集任务结束后工作区目标文件的指纹（存在性、文件类型、大小、mtime 与内容哈希/符号链接目标）。 */
function capturePostTaskFingerprint(root, relPath, info) {
  const fallback = {
    afterExists: true,
    afterKind: info?.symlink ? "symlink" : "file",
    afterSize: Number(info?.size ?? 0),
    afterMtimeMs: Number(info?.mtimeMs ?? 0),
    ...(info?.mtimeNs ? { afterMtimeNs: String(info.mtimeNs) } : {})
  };
  const absolute = resolveContainedPath(root, relPath, { rejectSymlinkComponents: true });
  if (!absolute) return fallback;

  let lstat;
  try {
    lstat = fs.lstatSync(absolute);
  } catch {
    // catch-ok: 捕获瞬间文件被并发删除或不可读时保留快照元数据
    return fallback;
  }

  const mtimeMs = Math.floor(lstat.mtimeMs);
  const mtimeNs = readBigintMtimeNs(absolute) ?? (info?.mtimeNs ? String(info.mtimeNs) : null);

  if (lstat.isSymbolicLink()) {
    let afterSymlinkTarget;
    try {
      afterSymlinkTarget = fs.readlinkSync(absolute);
    } catch {
      // catch-ok: 读取符号链接目标失败时仍保留 afterKind=symlink 以便类型校验
    }
    return {
      afterExists: true,
      afterKind: "symlink",
      afterSize: lstat.size,
      afterMtimeMs: mtimeMs,
      ...(mtimeNs ? { afterMtimeNs: mtimeNs } : {}),
      ...(afterSymlinkTarget !== undefined ? { afterSymlinkTarget } : {})
    };
  }

  if (lstat.isFile()) {
    let afterHash = null;
    try {
      afterHash = hashFileSha256(absolute);
    } catch {
      // catch-ok: 常规文件读取失败时回退使用 afterSize+afterMtime 漂移检测
    }
    return {
      afterExists: true,
      afterKind: "file",
      afterSize: lstat.size,
      afterMtimeMs: mtimeMs,
      ...(mtimeNs ? { afterMtimeNs: mtimeNs } : {}),
      afterHash
    };
  }

  return {
    afterExists: true,
    afterKind: lstat.isDirectory() ? "directory" : "other",
    afterSize: lstat.size,
    afterMtimeMs: mtimeMs,
    ...(mtimeNs ? { afterMtimeNs: mtimeNs } : {})
  };
}

/** Compare against the baseline and write manifest.json. */
export function captureResult(rootDir, taskId, workspaceDir) {
  const dir = artifactDir(rootDir, taskId);
  const beforeDir = path.join(dir, "before");
  const root = path.resolve(workspaceDir);
  let before = new Map();
  try {
    const record = JSON.parse(fs.readFileSync(path.join(dir, "baseline.json"), "utf8"));
    before = new Map(record.files ?? []);
  } catch {
    // catch-ok: 缺少或损坏 baseline.json 时按全量新增计算产物差异
  }
  const after = snapshotWorkspace(root);
  const added = [];
  const modified = [];
  const deleted = [];

  for (const [relPath, info] of after) {
    const previous = before.get(relPath);
    if (!previous) {
      added.push({ path: relPath, size: info.size, diffable: isTextName(relPath) && info.size <= SNAPSHOT_LIMITS.maxDiffBytes });
      continue;
    }
    const contentChanged = previous.hash && info.hash ? previous.hash !== info.hash : false;
    const symlinkChanged = Boolean(previous.symlink) !== Boolean(info.symlink);
    const mtimeChanged = previous.mtimeNs && info.mtimeNs
      ? previous.mtimeNs !== info.mtimeNs
      : previous.mtimeMs !== info.mtimeMs;
    if (previous.size !== info.size || mtimeChanged || contentChanged || symlinkChanged) {
      const previousInBaseline = fs.existsSync(path.join(beforeDir, relPath));
      modified.push({
        path: relPath,
        size: info.size,
        previousSize: previous.size,
        diffable: previousInBaseline && isTextName(relPath) && info.size <= SNAPSHOT_LIMITS.maxDiffBytes
      });
    }
  }
  for (const [relPath, info] of before) {
    if (!after.has(relPath)) deleted.push({ path: relPath, size: info.size, previousSize: info.size });
  }

  const listedAdded = added.slice(0, SNAPSHOT_LIMITS.listedArtifacts).map((entry) => ({
    ...entry,
    ...capturePostTaskFingerprint(root, entry.path, after.get(entry.path))
  }));
  const listedModified = modified.slice(0, SNAPSHOT_LIMITS.listedArtifacts).map((entry) => ({
    ...entry,
    ...capturePostTaskFingerprint(root, entry.path, after.get(entry.path))
  }));
  const listedDeleted = deleted.slice(0, SNAPSHOT_LIMITS.listedArtifacts).map((entry) => ({
    ...entry,
    afterExists: false,
    afterKind: "missing"
  }));

  const manifest = {
    taskId,
    workspace: root,
    capturedAt: new Date().toISOString(),
    counts: { added: added.length, modified: modified.length, deleted: deleted.length },
    added: listedAdded,
    modified: listedModified,
    deleted: listedDeleted,
    truncated: added.length + modified.length + deleted.length > SNAPSHOT_LIMITS.listedArtifacts
  };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
  return manifest;
}

export function readManifest(rootDir, taskId) {
  try {
    return JSON.parse(fs.readFileSync(path.join(artifactDir(rootDir, taskId), "manifest.json"), "utf8"));
  } catch {
    return null;
  }
}

export function readBaselineDir(rootDir, taskId) {
  return path.join(artifactDir(rootDir, taskId), "before");
}

function isUncPath(value) {
  return /^(\\\\|\/\/)/.test(String(value ?? ""));
}

function hasWindowsDrive(value) {
  return /^[A-Za-z]:/.test(String(value ?? ""));
}

function normalizeForCompare(targetPath) {
  const resolved = path.resolve(targetPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isWithinRoot(rootPath, targetPath) {
  const rootCmp = normalizeForCompare(rootPath);
  const targetCmp = normalizeForCompare(targetPath);
  if (targetCmp === rootCmp) return true;
  const prefix = rootCmp.endsWith(path.sep) ? rootCmp : `${rootCmp}${path.sep}`;
  return targetCmp.startsWith(prefix);
}

function isSafeRelPath(relPath) {
  if (typeof relPath !== "string" || !relPath || relPath.includes("\0")) return false;
  if (isUncPath(relPath) || hasWindowsDrive(relPath)) return false;
  if (relPath.startsWith("/") || relPath.startsWith("\\")) return false;
  if (path.isAbsolute(relPath) || path.win32.isAbsolute(relPath)) return false;
  const segments = relPath.split(/[\\/]+/);
  return !segments.some((seg) => !seg || seg === "." || seg === "..");
}

function realpathNative(targetPath) {
  if (typeof fs.realpathSync.native === "function") {
    return fs.realpathSync.native(targetPath);
  }
  return fs.realpathSync(targetPath);
}

/**
 * 校验并解析位于 baseDir 内的受控路径：
 * 拦截 UNC 路径、盘符越权、.. 穿越、悬空或逃逸符号链接，并在 Windows 下对盘符与路径做大小写不敏感比对。
 * 当 rejectSymlinkComponents=true 时，额外拒绝路径中任何已存在的中间目录符号链接/联接，防回滚写穿同工作区其他目录。
 */
function resolveContainedPath(baseDir, relPath, { mustExist = false, rejectSymlinkComponents = false } = {}) {
  if (!baseDir || typeof baseDir !== "string" || isUncPath(baseDir)) return null;
  if (!isSafeRelPath(relPath)) return null;
  const root = path.resolve(baseDir);
  if (isUncPath(root)) return null;
  const absolute = path.resolve(root, relPath);
  if (isUncPath(absolute) || !isWithinRoot(root, absolute)) return null;

  let realRoot;
  try {
    realRoot = realpathNative(root);
  } catch {
    return mustExist ? null : absolute;
  }
  if (isUncPath(realRoot)) return null;

  if (rejectSymlinkComponents) {
    const segs = relPath.split(/[\\/]+/).filter(Boolean);
    let cursor = root;
    for (let i = 0; i < segs.length - 1; i += 1) {
      cursor = path.join(cursor, segs[i]);
      try {
        const st = fs.lstatSync(cursor);
        if (st.isSymbolicLink()) return null;
      } catch (err) {
        if (err?.code === "ENOENT") break;
        return null;
      }
    }
  }

  let lstat = null;
  try {
    lstat = fs.lstatSync(absolute);
  } catch (error) {
    if (error?.code !== "ENOENT") return null;
  }

  if (lstat) {
    if (rejectSymlinkComponents && lstat.isSymbolicLink()) {
      // 叶节点符号链接允许交由调用方仅 unlink 链接本身（不解引用其目标），只要其父目录已被严格校验
      return absolute;
    }
    let realTarget;
    try {
      realTarget = realpathNative(absolute);
    } catch {
      // 悬空符号链接可能指向工作区外目标，直接拒绝
      return null;
    }
    if (isUncPath(realTarget) || !isWithinRoot(realRoot, realTarget)) return null;
    return absolute;
  }

  if (mustExist) return null;

  // 目标尚不存在时，校验最近存在的祖先目录仍被限制在 realRoot 内
  let ancestor = path.dirname(absolute);
  while (ancestor && isWithinRoot(root, ancestor)) {
    try {
      const realAncestor = realpathNative(ancestor);
      if (isUncPath(realAncestor) || !isWithinRoot(realRoot, realAncestor)) return null;
      return absolute;
    } catch (error) {
      if (error?.code !== "ENOENT") return null;
      const parent = path.dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
  }
  return null;
}

/**
 * Resolve an artifact path for reading: it must be inside the workspace and
 * must appear in the manifest. Returns the absolute path or null.
 */
export function resolveArtifactFile({ rootDir, taskId, workspace, relPath }) {
  if (!isSafeRelPath(relPath)) return null;
  const manifest = readManifest(rootDir, taskId);
  if (!manifest) return null;
  const listed = [...(manifest.added ?? []), ...(manifest.modified ?? []), ...(manifest.deleted ?? [])]
    .some((entry) => entry.path === relPath);
  if (!listed) return null;
  // The manifest records the workspace the worker actually used at capture
  // time; a caller's guess (derived from config today) may have drifted, so
  // the recorded path wins. Falling back to the caller keeps old manifests
  // readable.
  const baseDir = manifest.workspace ?? workspace;
  return resolveContainedPath(baseDir, relPath);
}

/** Longest-common-subsequence line diff, bounded and dependency-free. */
export function lineDiff(beforeText, afterText) {
  const a = beforeText.split("\n");
  const b = afterText.split("\n");
  const n = a.length;
  const m = b.length;
  if (n * m > 4_000_000) {
    return [{ type: "too-large", text: `cannot diff ${n}×${m} lines; showing sizes only` }];
  }
  const lengths = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      lengths[i][j] = a[i] === b[j] ? lengths[i + 1][j + 1] + 1 : Math.max(lengths[i + 1][j], lengths[i][j + 1]);
    }
  }
  const out = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ type: "context", text: a[i] });
      i += 1;
      j += 1;
    } else if (lengths[i + 1][j] >= lengths[i][j + 1]) {
      out.push({ type: "removed", text: a[i] });
      i += 1;
    } else {
      out.push({ type: "added", text: b[j] });
      j += 1;
    }
  }
  while (i < n) { out.push({ type: "removed", text: a[i] }); i += 1; }
  while (j < m) { out.push({ type: "added", text: b[j] }); j += 1; }
  return out;
}

/** Build a diff for one artifact (added file = whole file as additions). */
export function artifactDiff({ rootDir, taskId, workspace, relPath }) {
  const absolute = resolveArtifactFile({ rootDir, taskId, workspace, relPath });
  if (!absolute) return { ok: false, error: "artifact not listed for this task" };
  let afterText = "";
  try {
    const stat = fs.statSync(absolute);
    if (stat.size > SNAPSHOT_LIMITS.maxDiffBytes) {
      return { ok: false, error: `file is too large to diff (${stat.size} bytes)` };
    }
    afterText = fs.readFileSync(absolute, "utf8");
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? error.code : "";
    return { ok: false, error: code === "ENOENT" ? "artifact is gone" : "failed to read artifact" };
  }
  const baselinePath = resolveContainedPath(readBaselineDir(rootDir, taskId), relPath);
  let beforeText = "";
  let mode = "added";
  if (baselinePath && fs.existsSync(baselinePath)) {
    try {
      beforeText = fs.readFileSync(baselinePath, "utf8");
      mode = "modified";
    } catch {
      mode = "modified";
    }
  }
  return { ok: true, path: relPath, mode, hunks: lineDiff(beforeText, afterText) };
}

/** One-line summary for a feed entry or notification. */
export function formatArtifactSummary(manifest) {
  if (!manifest) return "";
  const { added, modified, deleted } = manifest.counts;
  if (!added && !modified && !deleted) return "no files changed";
  const parts = [];
  if (added) parts.push(`${added} added`);
  if (modified) parts.push(`${modified} modified`);
  if (deleted) parts.push(`${deleted} deleted`);
  return `${parts.join(", ")}`;
}

/**
 * Build a real unified diff for one file.
 *
 * Hand-rolling hunk headers is a good way to produce a patch that looks right
 * and does not apply, so the diff comes from `git diff --no-index` — the same
 * engine that will consume it. A missing side is /dev/null, which gives proper
 * create/delete semantics instead of a file that merely looks emptied.
 */
export function toUnifiedPatch({ relPath, beforeText, afterText, context = 3, gitCommand = "git" }) {
  if (beforeText === afterText) return "";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "equaxis-patch-"));
  const name = path.basename(relPath) || "file";
  const beforeFile = path.join(dir, "before", name);
  const afterFile = path.join(dir, "after", name);
  try {
    fs.mkdirSync(path.dirname(beforeFile), { recursive: true });
    fs.mkdirSync(path.dirname(afterFile), { recursive: true });
    if (beforeText !== null) fs.writeFileSync(beforeFile, beforeText, "utf8");
    if (afterText !== null) fs.writeFileSync(afterFile, afterText, "utf8");
    const beforeArg = beforeText === null ? "/dev/null" : path.join("before", name);
    const afterArg = afterText === null ? "/dev/null" : path.join("after", name);
    const probe = spawnSync(gitCommand, ["-c", "core.autocrlf=false", "diff", "--no-index", "--no-color", `--unified=${context}`, beforeArg, afterArg], {
      cwd: dir,
      encoding: "utf8",
      windowsHide: true
    });
    // git exits 1 when the inputs differ, which is the normal case here.
    if (probe.error || (probe.status !== 0 && probe.status !== 1)) {
      return { error: `git diff failed: ${probe.error?.message ?? `exit ${probe.status}`}` };
    }
    const lines = String(probe.stdout ?? "").split("\n");
    const kept = [];
    for (const line of lines) {
      if (line.startsWith("diff --git") || line.startsWith("index ")) continue;
      // Rebuild the file headers from the logical paths: git prefixes its own
      // a/ and b/ (and the temp directory), so textual replacement of the
      // arguments does not match.
      if (line.startsWith("--- ")) {
        kept.push(beforeText === null ? "--- /dev/null" : `--- a/${relPath}`);
        continue;
      }
      if (line.startsWith("+++ ")) {
        kept.push(afterText === null ? "+++ /dev/null" : `+++ b/${relPath}`);
        continue;
      }
      if (line.startsWith("@@") || line.startsWith("new file mode") || line.startsWith("deleted file mode")) {
        kept.push(line);
        continue;
      }
      if (line.startsWith("+") || line.startsWith("-") || line.startsWith(" ") || line.startsWith("\\ ")) {
        kept.push(line);
      }
    }
    if (!kept.some((line) => line.startsWith("@@"))) return "";
    return `${kept.join("\n").replace(/\n+$/, "")}\n`;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const PATCHABLE = (entry) => Boolean(entry.diffable);

/** A patch is either text or an error to report; never a silent gap. */
function patchText(result, skipped, relPath) {
  if (typeof result === "string") return result;
  skipped.push({ path: relPath, reason: result?.error ?? "patch generation failed" });
  return "";
}

/**
 * Build a git-apply-able patch for everything a task changed. Files that were
 * not captured as text (binaries, oversized) are reported as skipped rather
 * than silently omitted from a patch the caller will trust.
 */
export function buildTaskPatch({ rootDir, taskId, workspace }) {
  const manifest = readManifest(rootDir, taskId);
  if (!manifest) return { ok: false, error: "no artifacts for this task" };
  const root = path.resolve(manifest.workspace ?? workspace);
  const baseline = readBaselineDir(rootDir, taskId);
  const parts = [];
  const skipped = [];

  const read = (file) => {
    try {
      return fs.readFileSync(file, "utf8");
    } catch {
      return null;
    }
  };

  for (const entry of manifest.added ?? []) {
    if (!PATCHABLE(entry)) {
      skipped.push({ path: entry.path, reason: "not captured as text (binary or oversized)" });
      continue;
    }
    const target = resolveContainedPath(root, entry.path, { mustExist: true });
    const after = target ? read(target) : null;
    if (after === null) {
      skipped.push({ path: entry.path, reason: "no longer readable" });
      continue;
    }
    const patch = patchText(toUnifiedPatch({ relPath: entry.path, beforeText: null, afterText: after }), skipped, entry.path);
    if (patch) parts.push(patch);
  }
  for (const entry of manifest.modified ?? []) {
    if (!PATCHABLE(entry)) {
      skipped.push({ path: entry.path, reason: "not captured as text (binary or oversized)" });
      continue;
    }
    const beforeTarget = resolveContainedPath(baseline, entry.path, { mustExist: true });
    const afterTarget = resolveContainedPath(root, entry.path, { mustExist: true });
    const before = beforeTarget ? read(beforeTarget) : null;
    const after = afterTarget ? read(afterTarget) : null;
    if (before === null || after === null) {
      skipped.push({ path: entry.path, reason: "baseline or current content is missing" });
      continue;
    }
    const patch = patchText(toUnifiedPatch({ relPath: entry.path, beforeText: before, afterText: after }), skipped, entry.path);
    if (patch) parts.push(patch);
  }
  for (const entry of manifest.deleted ?? []) {
    const beforeTarget = resolveContainedPath(baseline, entry.path, { mustExist: true });
    const before = beforeTarget ? read(beforeTarget) : null;
    if (before === null) {
      skipped.push({ path: entry.path, reason: "deleted file was not captured as text" });
      continue;
    }
    const patch = patchText(toUnifiedPatch({ relPath: entry.path, beforeText: before, afterText: null }), skipped, entry.path);
    if (patch) parts.push(patch);
  }

  return {
    ok: true,
    taskId,
    workspace: root,
    counts: manifest.counts,
    skipped,
    patch: parts.join("")
  };
}

function normalizeWorkspaceKey(workspaceDir) {
  if (!workspaceDir) return null;
  const resolved = path.resolve(String(workspaceDir));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function parseTaskTimestampMs(task, manifest) {
  for (const raw of [task?.finishedAt, manifest?.capturedAt, task?.createdAt]) {
    if (!raw) continue;
    const ms = Date.parse(String(raw));
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

/** Which later tasks also touched these paths (so a revert cannot clobber them). */
export function findLaterTouches(rootDir, taskId, paths, { tasks = [] } = {}) {
  const wanted = new Set(paths);
  const targetManifest = readManifest(rootDir, taskId);
  const targetWsKey = normalizeWorkspaceKey(targetManifest?.workspace);
  const targetIdx = tasks.findIndex((t) => t.id === taskId);
  const targetTask = targetIdx >= 0 ? tasks[targetIdx] : null;
  const targetTs = parseTaskTimestampMs(targetTask, targetManifest);
  const touches = [];
  for (let idx = 0; idx < tasks.length; idx += 1) {
    const task = tasks[idx];
    if (task.id === taskId) continue;
    const manifest = readManifest(rootDir, task.id);
    if (!manifest) continue;
    const candWsKey = normalizeWorkspaceKey(manifest.workspace);
    if (targetWsKey && candWsKey && candWsKey !== targetWsKey) {
      continue;
    }
    const candTs = parseTaskTimestampMs(task, manifest);
    if (targetTs !== null && candTs !== null) {
      if (candTs < targetTs) continue;
      if (candTs === targetTs && targetIdx >= 0 && idx < targetIdx) continue;
    } else if (targetIdx >= 0 && idx < targetIdx) {
      continue;
    }
    const changed = [...(manifest.added ?? []), ...(manifest.modified ?? []), ...(manifest.deleted ?? [])]
      .map((entry) => entry.path)
      .filter((relPath) => wanted.has(relPath));
    if (changed.length) touches.push({ taskId: task.id, status: task.status, finishedAt: task.finishedAt ?? null, paths: [...new Set(changed)] });
  }
  return touches;
}

function hasPostTaskFingerprint(entry) {
  return Boolean(
    entry &&
      (Object.prototype.hasOwnProperty.call(entry, "afterExists") ||
        Object.prototype.hasOwnProperty.call(entry, "afterKind") ||
        Object.prototype.hasOwnProperty.call(entry, "afterHash") ||
        Object.prototype.hasOwnProperty.call(entry, "afterSize") ||
        Object.prototype.hasOwnProperty.call(entry, "afterMtimeMs") ||
        Object.prototype.hasOwnProperty.call(entry, "afterMtimeNs"))
  );
}

/** 以不跟随符号链接的方式检查当前工作区路径状态，供回滚前置原子冲突预检使用。 */
function inspectWorkspaceEntry(root, relPath) {
  if (!isSafeRelPath(relPath)) return { safe: false, reason: "unsafe_path" };
  const resolvedRoot = path.resolve(root);
  if (isUncPath(resolvedRoot)) return { safe: false, reason: "unsafe_root" };
  const absolute = path.resolve(resolvedRoot, relPath);
  if (isUncPath(absolute) || !isWithinRoot(resolvedRoot, absolute)) {
    return { safe: false, reason: "outside_root" };
  }

  let realRoot;
  try {
    realRoot = realpathNative(resolvedRoot);
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { safe: true, exists: false, kind: "missing", absolute };
    }
    return { safe: true, unreadable: true, error: String(err?.code ?? err?.message ?? err), absolute };
  }
  if (isUncPath(realRoot)) return { safe: false, reason: "unsafe_root" };

  const segs = relPath.split(/[\\/]+/).filter(Boolean);
  let cursor = resolvedRoot;
  for (let i = 0; i < segs.length - 1; i += 1) {
    cursor = path.join(cursor, segs[i]);
    try {
      const st = fs.lstatSync(cursor);
      if (st.isSymbolicLink()) {
        return {
          safe: true,
          exists: false,
          kind: "symlink_ancestor",
          ancestor: segs.slice(0, i + 1).join("/"),
          absolute
        };
      }
      if (!st.isDirectory()) {
        return {
          safe: true,
          exists: false,
          kind: "non_dir_ancestor",
          ancestor: segs.slice(0, i + 1).join("/"),
          absolute
        };
      }
    } catch (err) {
      if (err?.code === "ENOENT") {
        return { safe: true, exists: false, kind: "missing", absolute };
      }
      return { safe: true, unreadable: true, error: String(err?.code ?? err?.message ?? err), absolute };
    }
  }

  let lstat;
  try {
    lstat = fs.lstatSync(absolute);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
      return { safe: true, exists: false, kind: "missing", absolute };
    }
    return { safe: true, unreadable: true, error: String(err?.code ?? err?.message ?? err), absolute };
  }

  const mtimeMs = Math.floor(lstat.mtimeMs);
  const mtimeNs = readBigintMtimeNs(absolute);

  if (lstat.isSymbolicLink()) {
    let symlinkTarget;
    try {
      symlinkTarget = fs.readlinkSync(absolute);
    } catch {
      // catch-ok: 读取符号链接目标失败时仍保留 kind=symlink 以触发类型校验
    }
    return {
      safe: true,
      exists: true,
      kind: "symlink",
      size: lstat.size,
      mtimeMs,
      ...(mtimeNs ? { mtimeNs } : {}),
      ...(symlinkTarget !== undefined ? { symlinkTarget } : {}),
      absolute
    };
  }

  if (lstat.isDirectory()) {
    return {
      safe: true,
      exists: true,
      kind: "directory",
      size: lstat.size,
      mtimeMs,
      ...(mtimeNs ? { mtimeNs } : {}),
      absolute
    };
  }

  if (lstat.isFile()) {
    let realTarget;
    try {
      realTarget = realpathNative(absolute);
    } catch (err) {
      return { safe: true, unreadable: true, error: String(err?.code ?? err?.message ?? err), absolute };
    }
    if (isUncPath(realTarget) || !isWithinRoot(realRoot, realTarget)) {
      return { safe: false, reason: "outside_root" };
    }
    return {
      safe: true,
      exists: true,
      kind: "file",
      size: lstat.size,
      mtimeMs,
      ...(mtimeNs ? { mtimeNs } : {}),
      absolute
    };
  }

  return {
    safe: true,
    exists: true,
    kind: "other",
    size: lstat.size,
    mtimeMs,
    ...(mtimeNs ? { mtimeNs } : {}),
    absolute
  };
}

function checkEntryLocalDrift(root, entry, change) {
  const actual = inspectWorkspaceEntry(root, entry.path);
  const fingerprinted = hasPostTaskFingerprint(entry);

  // 非受控路径（如旧清单/篡改清单中的 UNC、.. 或逃逸联接）留给执行阶段按 unsafe path 跳过
  if (!actual.safe) return null;
  if (!fingerprinted && actual.kind === "symlink_ancestor") return null;

  if (actual.unreadable) {
    return {
      path: entry.path,
      change,
      reason: "unreadable",
      detail: actual.error ?? "unable to inspect workspace file"
    };
  }

  if (change === "deleted" || entry.afterExists === false || entry.afterKind === "missing") {
    if (actual.exists) {
      return {
        path: entry.path,
        change,
        reason: "recreated",
        expected: { exists: false, kind: "missing" },
        actual: { exists: true, kind: actual.kind, ...(typeof actual.size === "number" ? { size: actual.size } : {}) }
      };
    }
    if (actual.kind === "symlink_ancestor" || actual.kind === "non_dir_ancestor") {
      return {
        path: entry.path,
        change,
        reason: "type_changed",
        expected: { exists: false, kind: "missing" },
        actual: { exists: false, kind: actual.kind, ancestor: actual.ancestor }
      };
    }
    return null;
  }

  if (!actual.exists) {
    if (actual.kind === "symlink_ancestor" || actual.kind === "non_dir_ancestor") {
      return {
        path: entry.path,
        change,
        reason: "type_changed",
        expected: { exists: true, kind: entry.afterKind ?? "file" },
        actual: { exists: false, kind: actual.kind, ancestor: actual.ancestor }
      };
    }
    return {
      path: entry.path,
      change,
      reason: "deleted_externally",
      expected: { exists: true, kind: entry.afterKind ?? "file" },
      actual: { exists: false, kind: "missing" }
    };
  }

  if (fingerprinted) {
    const expectedKind = entry.afterKind ?? "file";
    if (actual.kind !== expectedKind) {
      return {
        path: entry.path,
        change,
        reason: "type_changed",
        expected: { exists: true, kind: expectedKind },
        actual: { exists: true, kind: actual.kind }
      };
    }
    if (expectedKind === "symlink") {
      if (entry.afterSymlinkTarget !== undefined && actual.symlinkTarget !== entry.afterSymlinkTarget) {
        return {
          path: entry.path,
          change,
          reason: "type_changed",
          expected: { exists: true, kind: "symlink", symlinkTarget: entry.afterSymlinkTarget },
          actual: { exists: true, kind: "symlink", symlinkTarget: actual.symlinkTarget }
        };
      }
      return null;
    }
    if (expectedKind === "file") {
      const expectedSize = typeof entry.afterSize === "number" ? entry.afterSize : entry.size;
      if (typeof expectedSize === "number" && actual.size !== expectedSize) {
        return {
          path: entry.path,
          change,
          reason: "content_modified",
          expected: { exists: true, kind: "file", size: expectedSize, ...(entry.afterHash ? { hash: entry.afterHash } : {}) },
          actual: { exists: true, kind: "file", size: actual.size }
        };
      }
      if (typeof entry.afterHash === "string" && entry.afterHash.length > 0) {
        let currentHash;
        try {
          currentHash = hashFileSha256(actual.absolute);
        } catch (err) {
          return {
            path: entry.path,
            change,
            reason: "unreadable",
            detail: String(err?.code ?? err?.message ?? err)
          };
        }
        if (currentHash !== entry.afterHash) {
          return {
            path: entry.path,
            change,
            reason: "content_modified",
            expected: { exists: true, kind: "file", size: expectedSize, hash: entry.afterHash },
            actual: { exists: true, kind: "file", size: actual.size, hash: currentHash }
          };
        }
        return null;
      }
      const mtimeDrifted = entry.afterMtimeNs && actual.mtimeNs
        ? actual.mtimeNs !== entry.afterMtimeNs
        : typeof entry.afterMtimeMs === "number"
          ? actual.mtimeMs !== entry.afterMtimeMs
          : false;
      if (mtimeDrifted) {
        return {
          path: entry.path,
          change,
          reason: "content_modified",
          expected: { exists: true, kind: "file", size: expectedSize, mtimeMs: entry.afterMtimeMs },
          actual: { exists: true, kind: "file", size: actual.size, mtimeMs: actual.mtimeMs }
        };
      }
    }
    return null;
  }

  // 兼容旧版无 post-task 指纹的 manifest：保留干净旧清单可回滚，仅阻断明确的目录替换或大小变化
  if (actual.kind === "directory") {
    return {
      path: entry.path,
      change,
      reason: "type_changed",
      expected: { exists: true, kind: "file" },
      actual: { exists: true, kind: "directory" }
    };
  }
  if (actual.kind === "file" && typeof entry.size === "number" && actual.size !== entry.size) {
    return {
      path: entry.path,
      change,
      reason: "content_modified",
      expected: { exists: true, kind: "file", size: entry.size },
      actual: { exists: true, kind: "file", size: actual.size }
    };
  }
  return null;
}

/** 原子预检：在修改任何文件之前扫描清单全部目标路径是否与任务结束后状态发生本地漂移。 */
function findLocalConflicts(root, manifest) {
  const conflicts = [];
  for (const entry of manifest.modified ?? []) {
    const conflict = checkEntryLocalDrift(root, entry, "modified");
    if (conflict) conflicts.push(conflict);
  }
  for (const entry of manifest.added ?? []) {
    const conflict = checkEntryLocalDrift(root, entry, "added");
    if (conflict) conflicts.push(conflict);
  }
  for (const entry of manifest.deleted ?? []) {
    const conflict = checkEntryLocalDrift(root, entry, "deleted");
    if (conflict) conflicts.push(conflict);
  }
  return conflicts;
}

/**
 * Undo a task in its workspace: restore modified files from the baseline,
 * delete files it added, and recreate files it deleted (when captured).
 *
 * Refuses when a later task OR local workspace edits changed any of these
 * paths unless `force` is set — silently discarding newer work would be worse
 * than refusing.
 */
export function revertTask({ rootDir, taskId, workspace, tasks = [], force = false }) {
  const manifest = readManifest(rootDir, taskId);
  if (!manifest) return { ok: false, error: "no artifacts for this task" };
  const root = path.resolve(manifest.workspace ?? workspace);
  const baseline = readBaselineDir(rootDir, taskId);

  const paths = [...(manifest.added ?? []), ...(manifest.modified ?? []), ...(manifest.deleted ?? [])].map((entry) => entry.path);
  const later = findLaterTouches(rootDir, taskId, paths, { tasks });
  const conflicts = findLocalConflicts(root, manifest);
  if (later.length && !force) {
    return {
      ok: false,
      conflict: true,
      error: `later tasks changed the same files (${later.map((entry) => `${String(entry.taskId).slice(0, 8)}`).join(", ")}) — pass --force to revert anyway`,
      later,
      conflicts
    };
  }
  if (conflicts.length && !force) {
    const preview = conflicts.slice(0, 3).map((entry) => entry.path).join(", ");
    const more = conflicts.length > 3 ? ` (+${conflicts.length - 3} more)` : "";
    return {
      ok: false,
      conflict: true,
      error: `workspace files changed after this task (${preview}${more}) — pass --force to revert anyway`,
      later,
      conflicts
    };
  }

  const restored = [];
  const removed = [];
  const skipped = [];

  const restoreFileSafely = (from, to) => {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    try {
      const existing = fs.lstatSync(to);
      if (existing.isSymbolicLink()) {
        // 严禁跟随叶节点符号链接覆写目标文件：先摘除符号链接再写回真实文件
        fs.unlinkSync(to);
      }
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
    fs.copyFileSync(from, to);
  };

  for (const entry of manifest.modified ?? []) {
    const from = resolveContainedPath(baseline, entry.path, { mustExist: true });
    const to = resolveContainedPath(root, entry.path, { rejectSymlinkComponents: true });
    if (!from || !to) {
      skipped.push({ path: entry.path, reason: "baseline copy not available or unsafe path" });
      continue;
    }
    try {
      restoreFileSafely(from, to);
      restored.push(entry.path);
    } catch (error) {
      skipped.push({ path: entry.path, reason: String(error?.message ?? error) });
    }
  }
  for (const entry of manifest.added ?? []) {
    const to = resolveContainedPath(root, entry.path, { rejectSymlinkComponents: true });
    if (!to) {
      skipped.push({ path: entry.path, reason: "unsafe path" });
      continue;
    }
    try {
      let isSymlink = false;
      try {
        isSymlink = fs.lstatSync(to).isSymbolicLink();
      } catch (err) {
        if (err?.code !== "ENOENT") throw err;
      }
      if (isSymlink) {
        fs.unlinkSync(to);
      } else {
        fs.rmSync(to, { force: true });
      }
      removed.push(entry.path);
    } catch (error) {
      skipped.push({ path: entry.path, reason: String(error?.message ?? error) });
    }
  }
  for (const entry of manifest.deleted ?? []) {
    const from = resolveContainedPath(baseline, entry.path, { mustExist: true });
    const to = resolveContainedPath(root, entry.path, { rejectSymlinkComponents: true });
    if (!from || !to) {
      skipped.push({ path: entry.path, reason: "deleted file was not captured as text" });
      continue;
    }
    try {
      restoreFileSafely(from, to);
      restored.push(entry.path);
    } catch (error) {
      skipped.push({ path: entry.path, reason: String(error?.message ?? error) });
    }
  }

  return {
    ok: true,
    taskId,
    workspace: root,
    restored,
    removed,
    skipped,
    forced: Boolean(force && (later.length || conflicts.length)),
    later,
    conflicts
  };
}
