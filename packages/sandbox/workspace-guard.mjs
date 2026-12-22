import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertPathInsideBase, assertSafePathSegments, normalizeMsysDrivePath } from "#protocol/path-safety";
import {
  assertPathInsideProjectOrRuntime,
  listProjectRuntimeCandidateDirs,
  resolveProjectRuntimeDir
} from "#protocol/equaxis-paths";

function normalizeSlashes(p) {
  return String(p ?? "").replaceAll("\\", "/");
}

const WINDOWS_RENAME_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES", "EEXIST"]);
const SYNC_WAIT_BUF = typeof SharedArrayBuffer === "function" ? new Int32Array(new SharedArrayBuffer(4)) : null;

function pauseSyncMs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return;
  if (SYNC_WAIT_BUF) {
    try {
      Atomics.wait(SYNC_WAIT_BUF, 0, 0, ms);
      return;
    } catch {
      // catch-ok: Atomics.wait may be disallowed on restricted threads
    }
  }
  const deadline = Date.now() + Math.min(ms, 200);
  while (Date.now() < deadline) {
    // brief bounded spin fallback when Atomics.wait is unavailable
  }
}

/**
 * 跨平台原子重命名（封装 Windows EPERM/EBUSY/EACCES/EEXIST 短暂重试，抵御杀软与索引器瞬间占用）。
 */
export function renameSyncWithRetry(
  fromPath,
  toPath,
  { maxAttempts = 6, baseDelayMs = 10, renameSyncImpl = fs.renameSync } = {}
) {
  const attempts = Math.max(1, Math.floor(Number(maxAttempts) || 6));
  const delayUnit = Number.isFinite(Number(baseDelayMs)) ? Math.max(0, Number(baseDelayMs)) : 10;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      renameSyncImpl(fromPath, toPath);
      return;
    } catch (error) {
      if (!WINDOWS_RENAME_RETRY_CODES.has(error?.code) || attempt === attempts) {
        throw error;
      }
      if (delayUnit > 0) pauseSyncMs(delayUnit * attempt);
    }
  }
}

function relPathCompareKey(relPath, platform = process.platform) {
  const norm = normalizeSlashes(relPath);
  return platform === "win32" ? norm.toLowerCase() : norm;
}

function lookupByRelPath(record, relPath, platform = process.platform) {
  if (!record || typeof record !== "object") return undefined;
  if (record instanceof Map) {
    if (record.has(relPath)) return record.get(relPath);
    if (platform === "win32") {
      const targetKey = relPathCompareKey(relPath, platform);
      for (const [k, v] of record.entries()) {
        if (relPathCompareKey(k, platform) === targetKey) return v;
      }
    }
    return undefined;
  }
  if (Object.prototype.hasOwnProperty.call(record, relPath)) return record[relPath];
  if (platform === "win32") {
    const targetKey = relPathCompareKey(relPath, platform);
    for (const [k, v] of Object.entries(record)) {
      if (relPathCompareKey(k, platform) === targetKey) return v;
    }
  }
  return undefined;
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
  const normalizedTarget = normalizeMsysDrivePath(targetPath);
  try {
    return assertPathInside(normalizedTarget, cwd);
  } catch (primaryErr) {
    const roots = Array.isArray(allowedRoots) ? allowedRoots : [];
    const isAbs =
      path.isAbsolute(normalizedTarget) ||
      /^[A-Za-z]:[\\/]/.test(normalizedTarget) ||
      /^(?:\\\\|\/\/)/.test(normalizedTarget);
    const sepPrefix = cwd.endsWith("/") || cwd.endsWith("\\") ? cwd : `${cwd}${path.sep}`;
    const candidate = isAbs ? normalizedTarget : `${sepPrefix}${normalizedTarget}`;
    for (const rawRoot of roots) {
      if (typeof rawRoot !== "string" || !rawRoot.trim()) continue;
      const effectiveRoot = rawRoot.trim() === "<workspace>" ? cwd : rawRoot.trim();
      try {
        return assertPathInside(candidate, effectiveRoot);
      } catch {
        // catch-ok: 当前根目录未命中时继续探测其余授权根目录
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
  workspaceSnapshot = false,
  sessionId, toolName, toolCallId,
  traceDir = ".pi/runtime",
  reason = "",
  summary = ""
}) {
  const resolvedRoot = path.resolve(projectRoot);
  const baseDir = defaultCheckpointBase(resolvedRoot, traceDir);
  const rawId = id !== undefined && id !== null ? String(id).trim() : "";
  const chkId = assertSafeCheckpointId(rawId || checkpointIdFor(`${Date.now()}_${randomUUID().slice(0, 8)}`));
  const chkDir = resolveSafeCheckpointDir(baseDir, chkId);
  fs.mkdirSync(chkDir, { recursive: true });

  const entries = [];
  for (const file of files) {
    const { absPath, relPath } = assertPathInside(file, resolvedRoot);
    const stat = fs.lstatSync(absPath, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw new Error(`Not a regular checkpoint file: ${relPath}`);
    const existed = Boolean(stat);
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
      ...(existed ? { beforeHash: hashFileBytes(path.join(chkDir, backupRel)) } : {}),
      backupRel: backupRel ? normalizeSlashes(backupRel) : null
    });
  }

  const meta = {
    id: chkId,
    createdAt: new Date().toISOString(),
    createdSeq: ++nextCheckpointSeq,
    ...(sessionId ? { sessionId, toolName, toolCallId } : {}),
    ...(workspaceSnapshot ? { scope: "workspace" } : {}),
    reason: String(reason ?? ""),
    summary: String(summary ?? ""),
    files: entries
  };
  const metaPath = path.join(chkDir, "meta.json");
  const metaTemp = path.join(chkDir, `.meta.${randomUUID()}.tmp`);
  fs.writeFileSync(metaTemp, JSON.stringify(meta, null, 2) + "\n", { encoding: "utf8", flag: "wx" });
  try {
    renameSyncWithRetry(metaTemp, metaPath);
  } finally {
    try {
      fs.rmSync(metaTemp, { force: true });
    } catch {
      // catch-ok: best-effort cleanup of temp checkpoint meta file
    }
  }
  return meta;
}

export function listCheckpoints({ projectRoot, traceDir = ".equaxis/runtime", limit = 25, isolatedOnly = false } = {}) {
  const resolvedRoot = path.resolve(projectRoot);
  if (!fs.existsSync(resolvedRoot)) return [];
  const items = [];
  const seenIds = new Set();
  const bases = isolatedOnly
    ? [defaultCheckpointBase(resolvedRoot, traceDir)]
    : listCheckpointCandidateBases(resolvedRoot, traceDir);
  for (const baseDir of bases) {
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
        if (isolatedOnly && !isIsolatedCheckpoint(resolvedRoot, chkDir, baseDir)) continue;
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

// 只有工作区之外、属于本项目的用户隔离目录可出具删除凭据。旧工作区快照仍可用于恢复备份。
function isIsolatedCheckpoint(root, chkDir, base = defaultCheckpointBase(root)) {
  if (snapshotPathKey(path.dirname(chkDir)) !== snapshotPathKey(base)) return false;
  // 拒绝 chkDir 本身为 symlink/junction，同时允许 base 祖先链包含 8.3 短路径或平台符号链接（如 macOS /var -> /private/var）
  const chkStat = fs.lstatSync(chkDir, { throwIfNoEntry: false });
  if (!chkStat || !chkStat.isDirectory() || chkStat.isSymbolicLink()) return false;
  const realBase = fs.realpathSync.native(base);
  const realDir = fs.realpathSync.native(chkDir);
  const rel = path.relative(fs.realpathSync.native(root), realDir);
  if (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep)) return false;
  const metaStat = fs.lstatSync(path.join(chkDir, "meta.json"), { throwIfNoEntry: false });
  if (!metaStat) return false;
  return (
    snapshotPathKey(realDir) === snapshotPathKey(path.join(realBase, path.basename(chkDir))) &&
    metaStat.isFile() &&
    metaStat.nlink === 1
  );
}

function fileIdentity(stat) {
  return [stat.dev, stat.ino, stat.birthtimeNs, stat.ctimeNs, stat.mtimeNs, stat.size, stat.mode].join(":");
}

// 不将正文写入凭据。内容相同的替换文件、链接、目录或验证过程中发生变化的文件都不能删除。
function createdFileFingerprint(root, { relPath, size, source }, expectedHash) {
  const { absPath, realPath } = assertPathInside(relPath, root);
  const stat = fs.lstatSync(absPath, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isFile() || stat.nlink !== 1n || !stat.ino || Number(stat.size) !== size) return null;
  const target = path.join(fs.realpathSync.native(root), relPath);
  if (snapshotPathKey(realPath) !== snapshotPathKey(target)) return null;
  const contentHash = hashFileBytes(absPath);
  if (expectedHash !== undefined && expectedHash !== contentHash) return null;
  const identity = fileIdentity(stat);
  if (fileIdentity(fs.lstatSync(absPath, { bigint: true })) !== identity) return null;
  return hashText(JSON.stringify([source, snapshotPathKey(target), identity, contentHash]));
}

function writeSource(meta) {
  return [meta.id, meta.createdAt, meta.createdSeq];
}

function writeProof(meta) {
  const proof = meta.createdWrite;
  if (!proof || meta.files?.length !== 1 || meta.files[0].existed !== false || meta.files[0].relPath !== proof.relPath) return null;
  return { relPath: proof.relPath, size: proof.size, fingerprint: proof.fingerprint, source: writeSource(meta) };
}

/** 仅在一次成功的 write 返回后调用，确认磁盘内容与工具实际请求相同。 */
export function confirmCheckpointWrite({ projectRoot, traceDir, meta, expectedSize, expectedHash }) {
  const root = path.resolve(projectRoot);
  const base = defaultCheckpointBase(root, traceDir);
  const chkDir = resolveSafeCheckpointDir(base, meta.id);
  if (!isIsolatedCheckpoint(root, chkDir, base) || meta.files.length !== 1 || meta.files[0].existed !== false) return;
  const { relPath } = meta.files[0];
  if (typeof expectedHash !== "string") return;
  const fingerprint = createdFileFingerprint(root, { relPath, size: expectedSize, source: writeSource(meta) }, expectedHash);
  if (!fingerprint) return;
  const metaPath = path.join(chkDir, "meta.json");
  if (JSON.stringify(JSON.parse(fs.readFileSync(metaPath, "utf8"))) !== JSON.stringify(meta)) return;
  const next = { ...meta, createdWrite: { relPath, size: expectedSize, fingerprint } };
  const temp = path.join(chkDir, randomUUID() + ".tmp");
  fs.writeFileSync(temp, JSON.stringify(next, null, 2) + "\n", { flag: "wx" });
  try {
    renameSyncWithRetry(temp, metaPath);
  } finally {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      // catch-ok: best-effort cleanup of temp write-proof meta file
    }
  }
}

/** 整轮快照仅补入后续工具成功创建的文件，不扫描、推断或删除其他未跟踪文件。 */
export function confirmCheckpointMutation({
  projectRoot,
  traceDir,
  meta,
  expectedSize,
  expectedHash,
  expectedFiles = null,
  allowDeleted = false
}) {
  const root = path.resolve(projectRoot);
  const base = defaultCheckpointBase(root, traceDir);
  const dir = resolveSafeCheckpointDir(base, meta.id);
  if (!isIsolatedCheckpoint(root, dir, base)) return;
  const file = path.join(dir, "meta.json");
  if (JSON.stringify(JSON.parse(fs.readFileSync(file, "utf8"))) !== JSON.stringify(meta)) return;
  const postWriteFiles = Object.create(null);
  const next = { ...meta, postWriteFiles };
  for (const entry of meta.files) {
    const { relPath, existed } = entry;
    const { absPath } = assertPathInside(relPath, root);
    const stat = fs.lstatSync(absPath, { throwIfNoEntry: false });
    if (!stat) {
      if (allowDeleted && existed) {
        postWriteFiles[relPath] = { afterHash: null, afterSize: 0, deleted: true, recordedAt: new Date().toISOString() };
      }
      continue;
    }
    if (!stat.isFile() || stat.nlink !== 1) continue;
    const afterHash = hashFileBytes(absPath);
    const fileExpect = lookupByRelPath(expectedFiles, relPath);
    const effExpectedHash = typeof fileExpect?.expectedHash === "string" ? fileExpect.expectedHash : expectedHash;
    const effExpectedSize = Number.isInteger(fileExpect?.expectedSize) ? fileExpect.expectedSize : expectedSize;
    if (effExpectedHash && effExpectedHash !== afterHash) continue;
    if (!existed) {
      const hasPerFileProof = Boolean(fileExpect && typeof effExpectedHash === "string" && Number.isInteger(effExpectedSize));
      const hasSingleFileProof = meta.files.length === 1 && typeof effExpectedHash === "string" && Number.isInteger(effExpectedSize);
      if ((!hasPerFileProof && !hasSingleFileProof) || stat.size !== effExpectedSize) continue;
    }
    if (afterHash === entry.beforeHash) continue;
    const proof = { relPath, size: stat.size, source: writeSource(meta) };
    const fingerprint = createdFileFingerprint(root, proof, afterHash);
    if (!fingerprint) continue;
    postWriteFiles[relPath] = { afterHash, afterSize: stat.size, recordedAt: new Date().toISOString(), fingerprint };
    if (!existed && meta.files.length === 1) next.createdWrite = { relPath, size: stat.size, fingerprint };
  }
  if (!Object.keys(postWriteFiles).length) return;
  const temp = path.join(dir, randomUUID() + ".tmp");
  fs.writeFileSync(temp, JSON.stringify(next, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  try {
    renameSyncWithRetry(temp, file);
  } finally {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      // catch-ok: best-effort cleanup of temp mutation meta file
    }
  }
  return next;
}

export function verifyCheckpointIdentity(projectRoot, meta, relPath) {
  const post = lookupByRelPath(meta.postWriteFiles, relPath);
  return Boolean(post?.fingerprint && createdFileFingerprint(projectRoot,
    { relPath, size: post.afterSize, source: writeSource(meta) }, post.afterHash) === post.fingerprint);
}

export function readIsolatedBackup(projectRoot, meta, entry, traceDir) {
  if (!entry.existed) return null;
  const resolvedRoot = path.resolve(projectRoot);
  const base = defaultCheckpointBase(resolvedRoot, traceDir);
  const dir = resolveSafeCheckpointDir(base, meta.id);
  if (!isIsolatedCheckpoint(resolvedRoot, dir, base)) throw new Error("Checkpoint outside isolated history");
  const { absPath } = assertPathInside(entry.backupRel, dir);
  const stat = fs.lstatSync(absPath);
  if (!stat.isFile() || stat.nlink !== 1 || hashFileBytes(absPath) !== entry.beforeHash) throw new Error("Invalid checkpoint backup");
  return fs.readFileSync(absPath);
}

export function checkpointEntries({ projectRoot, chkDir, meta, traceDir }) {
  const resolvedRoot = path.resolve(projectRoot);
  const base = defaultCheckpointBase(resolvedRoot, traceDir);
  const files = meta.files ?? [];
  const entries = files.map(({ relPath, existed, backupRel }) => ({ relPath, existed, backupRel }));
  if (meta.id !== path.basename(chkDir) || !isIsolatedCheckpoint(resolvedRoot, chkDir, base)) return entries;
  if (meta.scope !== "workspace") {
    const proof = writeProof(meta);
    if (proof) entries[0].proof = proof;
    return entries;
  }
  const seen = new Set(entries.map((e) => snapshotPathKey(path.resolve(resolvedRoot, e.relPath))));
  const history = listCheckpoints({ projectRoot: resolvedRoot, traceDir, limit: Infinity, isolatedOnly: true });
  const index = history.findIndex((item) => item.id === meta.id && item.createdAt === meta.createdAt && item.createdSeq === meta.createdSeq);
  if (index < 1) return entries;
  for (const item of history.slice(0, index)) {
    const proof = writeProof(item);
    if (!proof) continue;
    const key = snapshotPathKey(path.resolve(resolvedRoot, proof.relPath));
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push({ relPath: proof.relPath, existed: false, backupRel: null, proof });
  }
  return entries;
}

export function restoreCheckpoint({ projectRoot, id, traceDir = ".equaxis/runtime", dryRun = false, previewHash }) {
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
  if (meta.id !== id) throw new Error(`Checkpoint ID mismatch: ${id}`);
  const plan = [];
  const retained = [];
  for (const entry of checkpointEntries({ projectRoot: resolvedRoot, chkDir, meta, traceDir })) {
    const { absPath, relPath } = assertPathInside(entry.relPath, resolvedRoot);
    const target = fs.lstatSync(absPath, { throwIfNoEntry: false });
    if (entry.existed && entry.backupRel) {
      assertSafePathSegments(entry.backupRel, { allowEmpty: false, allowAbsolute: false });
      const { absPath: backupAbs } = assertPathInside(entry.backupRel, chkDir);
      if (!fs.lstatSync(backupAbs, { throwIfNoEntry: false })?.isFile()) {
        throw new Error(`Checkpoint backup file missing or invalid: ${entry.backupRel}`);
      }
      if (target && (!target.isFile() || target.nlink !== 1)) {
        throw new Error(`Refusing to overwrite non-regular or linked file: ${relPath}`);
      }
      const before = target ? hashFileBytes(absPath) : null;
      const after = hashFileBytes(backupAbs);
      if (before !== after) plan.push({ relPath, absPath, action: "restored", backupAbs, before, after });
    } else if (entry.existed === false && target) {
      const proof = entry.proof;
      if (proof?.fingerprint && createdFileFingerprint(resolvedRoot, proof) === proof.fingerprint) {
        plan.push({ relPath, absPath, action: "deleted", proof });
      } else {
        retained.push(relPath);
      }
    }
  }
  const hash = hashText(JSON.stringify([meta.id, plan, retained]));
  if (previewHash !== undefined && previewHash !== hash) throw new Error("CHECKPOINT_PREVIEW_CHANGED");
  const restored = [];
  for (const { relPath, absPath, action, backupAbs, proof } of plan) {
    if (!dryRun && action === "deleted") {
      if (createdFileFingerprint(resolvedRoot, proof) !== proof.fingerprint) {
        retained.push(relPath);
        continue;
      }
      fs.unlinkSync(absPath);
    } else if (!dryRun) {
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      fs.copyFileSync(backupAbs, absPath);
    }
    restored.push({ relPath, action });
  }
  return { id: meta.id, restored, retained, previewHash: hash };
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
      // catch-ok: skip invalid checkpoint directory names during pruning
      continue;
    }
    if (!fs.existsSync(targetDir)) continue;
    fs.rmSync(targetDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 25 });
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

export function hashFileBytes(absPath) {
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
  let inUnifiedHunk = false;
  let hunkCountsKnown = false;
  let hunkOldRemaining = 0;
  let hunkNewRemaining = 0;
  for (const rawLine of patchText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    const blockMatch = /^\*\*\*\s+(?:Update|Delete|Add)\s+File:\s*(.+)$/i.exec(trimmed);
    if (blockMatch?.[1]) {
      inUnifiedHunk = false;
      hunkCountsKnown = false;
      targets.push(blockMatch[1].trim());
      continue;
    }
    const moveMatch = /^\*\*\*\s+Move\s+to:\s*(.+)$/i.exec(trimmed);
    if (moveMatch?.[1]) {
      inUnifiedHunk = false;
      hunkCountsKnown = false;
      targets.push(moveMatch[1].trim());
      continue;
    }
    const gitMatch = /^diff --git\s+a\/(.+?)\s+b\/(.+)$/.exec(trimmed);
    if (gitMatch?.[1] && gitMatch?.[2]) {
      inUnifiedHunk = false;
      hunkCountsKnown = false;
      targets.push(gitMatch[1].trim(), gitMatch[2].trim());
      continue;
    }
    const hunkHeader = /^@@\s+-\d+(?:,(\d+))?\s+\+\d+(?:,(\d+))?\s+@@/.exec(rawLine);
    if (hunkHeader) {
      inUnifiedHunk = true;
      hunkCountsKnown = true;
      hunkOldRemaining = hunkHeader[1] !== undefined ? Number.parseInt(hunkHeader[1], 10) : 1;
      hunkNewRemaining = hunkHeader[2] !== undefined ? Number.parseInt(hunkHeader[2], 10) : 1;
      if (hunkOldRemaining <= 0 && hunkNewRemaining <= 0) {
        inUnifiedHunk = false;
        hunkCountsKnown = false;
      }
      continue;
    }
    if (/^@@(?:\s|$)/.test(trimmed)) {
      inUnifiedHunk = true;
      hunkCountsKnown = false;
      continue;
    }
    if (inUnifiedHunk) {
      if (hunkCountsKnown) {
        if (rawLine.startsWith(" ")) {
          hunkOldRemaining -= 1;
          hunkNewRemaining -= 1;
        } else if (rawLine.startsWith("-")) {
          hunkOldRemaining -= 1;
        } else if (rawLine.startsWith("+")) {
          hunkNewRemaining -= 1;
        } else if (rawLine.startsWith("\\")) {
          continue;
        }
        if (hunkOldRemaining <= 0 && hunkNewRemaining <= 0) {
          inUnifiedHunk = false;
          hunkCountsKnown = false;
        }
      }
      continue;
    }
    const headerLine = trimmed.replace(/\t.*$/, "");
    const unifiedMatch = /^(?:\+\+\+|---)\s+(?:[ab]\/)?(.+)$/.exec(headerLine);
    if (unifiedMatch?.[1]) {
      const candidate = unifiedMatch[1].trim();
      if (candidate && candidate !== "/dev/null") {
        targets.push(candidate);
      }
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
    const { absPath, realPath } = resolveAcrossAllowedRoots(absOrRelPath, cwd, allowedRoots);
    const key = snapshotPathKey(realPath);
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
      const { absPath, relPath, realPath } = resolveAcrossAllowedRoots(target.path, cwd, allowedRoots);
      const prev = this.snapshots.get(snapshotPathKey(realPath));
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
