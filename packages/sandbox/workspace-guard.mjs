import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertPathInsideBase, assertSafePathSegments } from "#protocol/path-safety";

function normalizeSlashes(p) {
  return String(p ?? "").replaceAll("\\", "/");
}

/**
 * 强校验目标路径必须严格位于 rootDir 之内（复用 #protocol/path-safety：
 * 阻断空字节、NTFS ADS 流、无斜杠盘符、尾部点/空格、保留设备名、悬空 symlink 逃逸与 realpath 异常 fail-open）。
 */
export function assertPathInside(targetPath, rootDir) {
  const { absPath, relPath } = assertPathInsideBase(targetPath, rootDir);
  return { absPath, relPath };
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
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  const hash = createHash("sha256").update(String(callId ?? "")).digest("hex").slice(0, 8);
  return safe ? `chk_${safe}_${hash}` : `chk_${Date.now().toString(36)}_${hash}`;
}

// 进程内单调递增序号，用于在同毫秒创建时间平手时稳定区分快照先后
let nextCheckpointSeq = 0;

function defaultCheckpointBase(projectRoot, traceDir = ".pi/runtime") {
  const { absPath } = assertPathInside(path.join(traceDir, "checkpoints"), projectRoot);
  return absPath;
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
  const chkId = String(id ?? "").trim() || checkpointIdFor(Date.now());
  const chkDir = path.join(baseDir, chkId);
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

export function listCheckpoints({ projectRoot, traceDir = ".pi/runtime", limit = 25 } = {}) {
  const resolvedRoot = path.resolve(projectRoot);
  if (!fs.existsSync(resolvedRoot)) return [];
  const baseDir = defaultCheckpointBase(resolvedRoot, traceDir);
  if (!fs.existsSync(baseDir)) return [];
  const items = [];
  for (const name of fs.readdirSync(baseDir)) {
    const metaPath = path.join(baseDir, name, "meta.json");
    if (!fs.existsSync(metaPath)) continue;
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      items.push(meta);
    } catch {
      // skip corrupt metadata
    }
  }
  items.sort(compareCheckpointsNewestFirst);
  return items.slice(0, Math.max(1, limit));
}

export function restoreCheckpoint({ projectRoot, id, traceDir = ".pi/runtime" }) {
  const resolvedRoot = path.resolve(projectRoot);
  const baseDir = defaultCheckpointBase(resolvedRoot, traceDir);
  const chkDir = path.join(baseDir, String(id));
  const metaPath = path.join(chkDir, "meta.json");
  if (!fs.existsSync(metaPath)) {
    throw new Error(`Checkpoint not found: ${id}`);
  }
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  const restored = [];
  for (const entry of meta.files ?? []) {
    const { absPath, relPath } = assertPathInside(entry.relPath, resolvedRoot);
    if (entry.existed && entry.backupRel) {
      const backupAbs = path.join(chkDir, entry.backupRel);
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      fs.copyFileSync(backupAbs, absPath);
      restored.push({ relPath, action: "restored" });
    } else if (!entry.existed && fs.existsSync(absPath)) {
      fs.rmSync(absPath, { force: true });
      restored.push({ relPath, action: "deleted" });
    }
  }
  return { id: meta.id, restored };
}

export function pruneCheckpoints({ projectRoot, traceDir = ".pi/runtime", keep = 25 } = {}) {
  const baseDir = defaultCheckpointBase(path.resolve(projectRoot), traceDir);
  if (!fs.existsSync(baseDir)) return { removed: 0 };
  const all = listCheckpoints({ projectRoot, traceDir, limit: 10_000 });
  const stale = all.slice(Math.max(0, keep));
  for (const item of stale) {
    fs.rmSync(path.join(baseDir, item.id), { recursive: true, force: true });
  }
  return { removed: stale.length };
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

/**
 * 防止文件自读取后被并发外部修改而静默覆盖（Stale-Edit Guard）。
 */
export class StaleEditGuard {
  constructor() {
    this.snapshots = new Map();
  }

  recordRead(absOrRelPath, cwd, { allowedRoots = [] } = {}) {
    const { absPath } = resolveAcrossAllowedRoots(absOrRelPath, cwd, allowedRoots);
    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
      this.snapshots.delete(absPath);
      return null;
    }
    const stat = fs.statSync(absPath);
    const snap = {
      absPath,
      sha256: hashFileBytes(absPath),
      mtimeMs: stat.mtimeMs,
      size: stat.size
    };
    this.snapshots.set(absPath, snap);
    return snap;
  }

  validateBeforeEdit(toolName, input, { cwd, allowedRoots = [] } = {}) {
    if (toolName !== "edit" && toolName !== "write") return null;
    const rawPath = input?.path;
    if (typeof rawPath !== "string" || !rawPath.trim()) return null;
    const { absPath, relPath } = resolveAcrossAllowedRoots(rawPath, cwd, allowedRoots);
    const prev = this.snapshots.get(absPath);
    if (!prev) return null;

    if (!fs.existsSync(absPath)) {
      return {
        code: "STALE_EDIT",
        field: "path",
        message: `File "${relPath}" was deleted externally since it was last read`,
        retryable: true
      };
    }

    const currentHash = hashFileBytes(absPath);
    if (currentHash !== prev.sha256) {
      return {
        code: "STALE_EDIT",
        field: "path",
        message: `File "${relPath}" changed on disk since last read; re-read before editing`,
        retryable: true
      };
    }
    return null;
  }

  clear() {
    this.snapshots.clear();
  }
}
