import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertPathInsideBase, assertSafePathSegments } from "#protocol/path-safety";
import {
  assertPathInsideProjectOrRuntime,
  listProjectRuntimeCandidateDirs,
  resolveProjectRuntimeDir
} from "#protocol/equaxis-paths";

function normalizeSlashes(p) {
  return String(p ?? "").replaceAll("\\", "/");
}

/**
 * 强校验目标路径必须严格位于 rootDir 之内（复用 #protocol/path-safety：
 * 阻断空字节、NTFS ADS 流、无斜杠盘符、尾部点/空格、保留设备名、悬空 symlink 逃逸与 realpath 异常 fail-open）。
 */
export function assertPathInside(targetPath, rootDir) {
  const { absPath, relPath, realPath } = assertPathInsideBase(targetPath, rootDir);
  return { absPath, relPath, realPath };
}

function resolveAcrossAllowedRoots(targetPath, cwd, allowedRoots = []) {
  // 先强制语法段安全校验，避免外部授权根放过 ADS / NUL / 保留设备名
  assertSafePathSegments(targetPath, { allowEmpty: false, allowAbsolute: true });
  try {
    return assertPathInside(targetPath, cwd);
  } catch (primaryErr) {
    const roots = Array.isArray(allowedRoots) ? allowedRoots : [];
    const candidateAbs = path.resolve(cwd, targetPath);
    for (const rawRoot of roots) {
      if (typeof rawRoot !== "string" || !rawRoot.trim()) continue;
      const effectiveRoot = rawRoot.trim() === "<workspace>" ? cwd : rawRoot.trim();
      try {
        return assertPathInside(candidateAbs, effectiveRoot);
      } catch {
        // continue searching allowedRoots
      }
    }
    throw primaryErr;
  }
}

export function checkpointIdFor(callId) {
  const safe = String(callId ?? "")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/\.{2,}/g, "_")
    .replace(/^[_.]+|[_.]+$/g, "")
    .slice(0, 48);
  const hash = createHash("sha256").update(String(callId ?? "")).digest("hex").slice(0, 8);
  return safe ? `chk_${safe}_${hash}` : `chk_${Date.now().toString(36)}_${hash}`;
}

const SAFE_CHECKPOINT_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const RESERVED_WINDOWS_ID_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;

/**
 * 强校验 Checkpoint ID：拒绝路径穿越（..）、路径分隔符、NUL、尾随点、保留设备名或控制字符。
 */
export function assertSafeCheckpointId(id) {
  const safeId = typeof id === "string" ? id.trim() : "";
  if (
    !safeId ||
    safeId === "." ||
    safeId === ".." ||
    safeId.includes("..") ||
    safeId.includes("\0") ||
    safeId.includes("/") ||
    safeId.includes("\\") ||
    safeId.includes(":") ||
    safeId.endsWith(".") ||
    RESERVED_WINDOWS_ID_RE.test(safeId) ||
    !SAFE_CHECKPOINT_ID_RE.test(safeId)
  ) {
    throw new Error(`Invalid checkpoint ID: ${String(id ?? "")}`);
  }
  return safeId;
}

function resolveSafeCheckpointDir(baseDir, id) {
  const safeId = assertSafeCheckpointId(id);
  return assertPathInsideBase(safeId, baseDir).absPath;
}

// 进程内单调递增序号，用于在同毫秒创建时间平手时稳定区分快照先后
let nextCheckpointSeq = 0;

function resolveCheckpointBaseDir(projectRoot, traceDir = ".equaxis/runtime") {
  const resolvedRoot = path.resolve(projectRoot ?? process.cwd());
  if (typeof traceDir === "string" && traceDir.trim()) {
    assertSafePathSegments(traceDir, { allowEmpty: false, allowAbsolute: true });
  }
  const targetDir = resolveProjectRuntimeDir(resolvedRoot, {
    rawDir: traceDir,
    defaultSubdir: "checkpoints"
  });
  return assertPathInsideProjectOrRuntime(targetDir, resolvedRoot, {
    baseDirForRelative: resolvedRoot
  }).absPath;
}

function listCheckpointCandidateBases(projectRoot, traceDir = ".equaxis/runtime") {
  const resolvedRoot = path.resolve(projectRoot ?? process.cwd());
  if (typeof traceDir === "string" && traceDir.trim()) {
    assertSafePathSegments(traceDir, { allowEmpty: false, allowAbsolute: true });
  }
  return listProjectRuntimeCandidateDirs(resolvedRoot, {
    rawDir: traceDir,
    defaultSubdir: "checkpoints"
  }).map((dir) =>
    assertPathInsideProjectOrRuntime(dir, resolvedRoot, { baseDirForRelative: resolvedRoot }).absPath
  );
}

function defaultCheckpointBase(projectRoot, traceDir = ".equaxis/runtime") {
  return resolveCheckpointBaseDir(projectRoot, traceDir);
}

/**
 * 快照倒序比较器：按创建时间 -> 进程内单调序号 -> 快照 ID 确定性排列（最新在前）。
 */
function compareCheckpointsNewestFirst(a, b) {
  const timeCmp = String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? ""));
  if (timeCmp !== 0) return timeCmp;
  const seqA = Number.isFinite(a.createdSeq) ? a.createdSeq : -1;
  const seqB = Number.isFinite(b.createdSeq) ? b.createdSeq : -1;
  if (seqB !== seqA) return seqB - seqA;
  return String(b.id ?? "").localeCompare(String(a.id ?? ""));
}

/**
 * 捕获工作区文件修改前的物理快照（Checkpoint），用于 Hunk/工具级别安全回滚。
 */
export function createCheckpoint({
  projectRoot,
  id,
  files = [],
  traceDir = ".pi/runtime",
  reason = "",
  summary = ""
}) {
  const resolvedRoot = path.resolve(projectRoot);
  const baseDir = defaultCheckpointBase(resolvedRoot, traceDir);
  const rawId = id !== undefined && id !== null ? String(id).trim() : "";
  const chkId = assertSafeCheckpointId(rawId || checkpointIdFor(Date.now()));
  const chkDir = resolveSafeCheckpointDir(baseDir, chkId);
  fs.mkdirSync(chkDir, { recursive: true });

  const entries = [];
  for (const file of files) {
    const { absPath, relPath } = assertPathInside(file, resolvedRoot);
    const existed = fs.existsSync(absPath) && fs.statSync(absPath).isFile();
    let backupRel = null;
    if (existed) {
      backupRel = path.join("files", relPath);
      const backupAbs = path.join(chkDir, backupRel);
      fs.mkdirSync(path.dirname(backupAbs), { recursive: true });
      fs.copyFileSync(absPath, backupAbs);
    }
    entries.push({
      relPath,
      existed,
      backupRel: backupRel ? normalizeSlashes(backupRel) : null
    });
  }

  const meta = {
    id: chkId,
    createdAt: new Date().toISOString(),
    createdSeq: ++nextCheckpointSeq,
    reason: String(reason ?? ""),
    summary: String(summary ?? ""),
    files: entries
  };
  fs.writeFileSync(path.join(chkDir, "meta.json"), JSON.stringify(meta, null, 2) + "\n", "utf8");
  return meta;
}

export function listCheckpoints({ projectRoot, traceDir = ".equaxis/runtime", limit = 25 } = {}) {
  const resolvedRoot = path.resolve(projectRoot);
  if (!fs.existsSync(resolvedRoot)) return [];
  const items = [];
  const seenIds = new Set();
  for (const baseDir of listCheckpointCandidateBases(resolvedRoot, traceDir)) {
    if (!fs.existsSync(baseDir)) continue;
    for (const name of fs.readdirSync(baseDir)) {
      if (seenIds.has(name)) continue;
      let chkDir;
      try {
        chkDir = resolveSafeCheckpointDir(baseDir, name);
      } catch {
        // catch-ok: 忽略非法的快照目录名防止目录遍历失败
        continue;
      }
      const metaPath = path.join(chkDir, "meta.json");
      if (!fs.existsSync(metaPath)) continue;
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
        if (typeof meta?.id !== "string" || assertSafeCheckpointId(meta.id) !== name) {
          continue;
        }
        seenIds.add(name);
        items.push(meta);
      } catch {
        // catch-ok: skip corrupt or tampered metadata
      }
    }
  }
  items.sort(compareCheckpointsNewestFirst);
  return items.slice(0, Math.max(1, limit));
}

export function restoreCheckpoint({ projectRoot, id, traceDir = ".equaxis/runtime" }) {
  const resolvedRoot = path.resolve(projectRoot);
  const candidateBases = listCheckpointCandidateBases(resolvedRoot, traceDir);
  let chkDir = resolveSafeCheckpointDir(candidateBases[0], id);
  let metaPath = path.join(chkDir, "meta.json");
  for (const baseDir of candidateBases) {
    const candidateDir = resolveSafeCheckpointDir(baseDir, id);
    const candidateMeta = path.join(candidateDir, "meta.json");
    if (fs.existsSync(candidateMeta)) {
      chkDir = candidateDir;
      metaPath = candidateMeta;
      break;
    }
  }
  if (!fs.existsSync(metaPath)) {
    throw new Error(`Checkpoint not found: ${id}`);
  }
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  const restored = [];
  for (const entry of meta.files ?? []) {
    const { absPath, relPath } = assertPathInside(entry.relPath, resolvedRoot);
    if (entry.existed && entry.backupRel) {
      assertSafePathSegments(entry.backupRel, { allowEmpty: false, allowAbsolute: false });
      const { absPath: backupAbs } = assertPathInside(entry.backupRel, chkDir);
      if (!fs.existsSync(backupAbs) || !fs.statSync(backupAbs).isFile()) {
        throw new Error(`Checkpoint backup file missing or invalid: ${entry.backupRel}`);
      }
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      fs.copyFileSync(backupAbs, absPath);
      restored.push({ relPath, action: "restored" });
    } else if (!entry.existed) {
      let targetStat = null;
      try {
        targetStat = fs.lstatSync(absPath);
      } catch (err) {
        if (err?.code !== "ENOENT") throw err;
      }
      if (targetStat) {
        if (targetStat.isDirectory() && !targetStat.isSymbolicLink()) {
          throw new Error(`Refusing to delete unexpected directory during checkpoint restore: ${relPath}`);
        }
        fs.rmSync(absPath, { force: true });
        restored.push({ relPath, action: "deleted" });
      }
    }
  }
  return { id: meta.id, restored };
}

export function pruneCheckpoints({ projectRoot, traceDir = ".pi/runtime", keep = 25 } = {}) {
  const baseDir = defaultCheckpointBase(path.resolve(projectRoot), traceDir);
  if (!fs.existsSync(baseDir)) return { removed: 0 };
  const all = listCheckpoints({ projectRoot, traceDir, limit: 10_000 });
  const stale = all.slice(Math.max(0, keep));
  let removed = 0;
  for (const item of stale) {
    let targetDir;
    try {
      targetDir = resolveSafeCheckpointDir(baseDir, item.id);
    } catch {
      continue;
    }
    fs.rmSync(targetDir, { recursive: true, force: true });
    removed += 1;
  }
  return { removed };
}

export class CheckpointStore {
  constructor({ projectRoot, traceDir = ".pi/runtime", keep = 25 } = {}) {
    this.projectRoot = path.resolve(projectRoot ?? process.cwd());
    this.traceDir = traceDir;
    this.keep = keep;
  }

  capture(files, opts = {}) {
    const meta = createCheckpoint({
      projectRoot: this.projectRoot,
      traceDir: this.traceDir,
      files,
      ...opts
    });
    pruneCheckpoints({ projectRoot: this.projectRoot, traceDir: this.traceDir, keep: this.keep });
    return meta;
  }

  list(opts = {}) {
    return listCheckpoints({ projectRoot: this.projectRoot, traceDir: this.traceDir, ...opts });
  }

  restore(id) {
    return restoreCheckpoint({ projectRoot: this.projectRoot, id, traceDir: this.traceDir });
  }

  prune(keep = this.keep) {
    return pruneCheckpoints({ projectRoot: this.projectRoot, traceDir: this.traceDir, keep });
  }
}

function hashFileBytes(absPath) {
  const buf = fs.readFileSync(absPath);
  return createHash("sha256").update(buf).digest("hex");
}

/**
 * 计算 UTF-8 文本的 SHA-256 摘要（用于 AST 编辑与并发新鲜度比对）。
 */
export function hashText(text) {
  return createHash("sha256").update(String(text ?? ""), "utf8").digest("hex");
}

const STALE_GUARD_EDIT_TOOLS = new Set([
  "edit",
  "edit_file",
  "write",
  "write_file",
  "multi_edit",
  "apply_patch"
]);

function snapshotPathKey(absPath) {
  const resolved = path.resolve(absPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function extractPatchTextTargets(patchText) {
  if (typeof patchText !== "string" || !patchText.trim()) return [];
  const targets = [];
  for (const rawLine of patchText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    const blockMatch = /^\*\*\*\s+(?:Update|Delete|Add)\s+File:\s*(.+)$/i.exec(trimmed);
    if (blockMatch?.[1]) {
      targets.push(blockMatch[1].trim());
      continue;
    }
    const moveMatch = /^\*\*\*\s+Move\s+to:\s*(.+)$/i.exec(trimmed);
    if (moveMatch?.[1]) {
      targets.push(moveMatch[1].trim());
      continue;
    }
    const unifiedMatch = /^(?:\+\+\+|---)\s+(?:[ab]\/)?(.+)$/.exec(trimmed);
    if (unifiedMatch?.[1] && unifiedMatch[1] !== "/dev/null") {
      targets.push(unifiedMatch[1].trim());
      continue;
    }
    const gitMatch = /^diff --git\s+a\/(.+?)\s+b\/(.+)$/.exec(trimmed);
    if (gitMatch?.[1] && gitMatch?.[2]) {
      targets.push(gitMatch[1].trim(), gitMatch[2].trim());
    }
  }
  return targets;
}

function collectStaleEditTargets(toolName, input) {
  if (!STALE_GUARD_EDIT_TOOLS.has(toolName)) return [];
  const targets = [];
  const pushTarget = (field, rawPath) => {
    if (typeof rawPath === "string" && rawPath.trim()) {
      targets.push({ field, path: rawPath });
    }
  };

  if (input && typeof input === "object") {
    pushTarget("path", input.path);
    if (!input.path) pushTarget("file_path", input.file_path);

    if (toolName === "multi_edit" || toolName === "apply_patch") {
      for (const listName of ["files", "edits"]) {
        const list = input[listName];
        if (!Array.isArray(list)) continue;
        list.forEach((entry, idx) => {
          if (!entry || typeof entry !== "object") return;
          if (typeof entry.path === "string" && entry.path.trim()) {
            pushTarget(`${listName}[${idx}].path`, entry.path);
          } else if (typeof entry.file_path === "string" && entry.file_path.trim()) {
            pushTarget(`${listName}[${idx}].file_path`, entry.file_path);
          }
        });
      }
    }

    if (toolName === "apply_patch") {
      for (const patchField of ["patch", "diff", "content", "raw"]) {
        if (typeof input[patchField] === "string") {
          for (const parsedPath of extractPatchTextTargets(input[patchField])) {
            pushTarget(patchField, parsedPath);
          }
        }
      }
    }
  } else if (toolName === "apply_patch" && typeof input === "string") {
    for (const parsedPath of extractPatchTextTargets(input)) {
      pushTarget("patch", parsedPath);
    }
  }

  return targets;
}

/**
 * 防止文件自读取后被并发外部修改而静默覆盖（Stale-Edit Guard）。
 */
export class StaleEditGuard {
  constructor() {
    this.snapshots = new Map();
  }

  recordRead(absOrRelPath, cwd, { allowedRoots = [] } = {}) {
    const { absPath } = resolveAcrossAllowedRoots(absOrRelPath, cwd, allowedRoots);
    const key = snapshotPathKey(absPath);
    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
      this.snapshots.delete(key);
      return null;
    }
    const stat = fs.statSync(absPath);
    const snap = {
      absPath,
      sha256: hashFileBytes(absPath),
      mtimeMs: stat.mtimeMs,
      size: stat.size
    };
    this.snapshots.set(key, snap);
    return snap;
  }

  validateBeforeEdit(toolName, input, { cwd, allowedRoots = [] } = {}) {
    const targets = collectStaleEditTargets(toolName, input);
    if (targets.length === 0) return null;

    for (const target of targets) {
      const { absPath, relPath } = resolveAcrossAllowedRoots(target.path, cwd, allowedRoots);
      const prev = this.snapshots.get(snapshotPathKey(absPath));
      if (!prev) continue;

      if (!fs.existsSync(absPath)) {
        return {
          code: "STALE_EDIT",
          field: target.field,
          message: `File "${relPath}" was deleted externally since it was last read`,
          retryable: true
        };
      }

      if (!fs.statSync(absPath).isFile()) {
        return {
          code: "STALE_EDIT",
          field: target.field,
          message: `Target "${relPath}" is no longer a regular file since it was last read`,
          retryable: true
        };
      }

      const currentHash = hashFileBytes(absPath);
      if (currentHash !== prev.sha256) {
        return {
          code: "STALE_EDIT",
          field: target.field,
          message: `File "${relPath}" changed on disk since last read; re-read before editing`,
          retryable: true
        };
      }
    }
    return null;
  }

  clear() {
    this.snapshots.clear();
  }
}
