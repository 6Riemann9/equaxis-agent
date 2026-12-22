import fs from "node:fs";
import path from "node:path";

/**
 * 跨包共享的路径牢笼与符号链接安全解析原语（仅依赖 node:fs / node:path）。
 */

const WINDOWS_BARE_DRIVE_RE = /^[A-Za-z]:(?![/\\])/;
const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:/;
const MSYS_DRIVE_PATH_RE = /^\/([A-Za-z])\/(.*)$/;
const PORTABLE_ABSOLUTE_RE = /^([A-Za-z]:[\\/]|[\\/]{2})/;
const UNC_PREFIX_RE = /^(?:\\\\|\/\/)/;
const WINDOWS_RESERVED_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;
const DEFAULT_MAX_SYMLINK_DEPTH = 40;

/**
 * 在 Windows 平台将 MSYS/Git Bash 盘符路径（`/c/Users/...`）规范化为 `C:/Users/...`。
 * 保留 UNC 路径（`//server/share`）与其他非单盘符 POSIX 路径原样不变。
 */
export function normalizeMsysDrivePath(rawPath, platform = process.platform) {
  if (typeof rawPath !== "string") return rawPath;
  if (platform !== "win32") return rawPath;
  const match = MSYS_DRIVE_PATH_RE.exec(rawPath);
  if (!match) return rawPath;
  return `${match[1].toUpperCase()}:/${match[2]}`;
}

function stripWinExtendedPrefix(p) {
  const str = String(p ?? "");
  if (str.slice(0, 8).toLowerCase() === "\\\\?\\unc\\") {
    return `\\\\${str.slice(8)}`;
  }
  if (str.startsWith("\\\\?\\")) {
    return str.slice(4);
  }
  return str;
}

function normalizeSlashes(p) {
  return String(p ?? "").replaceAll("\\", "/");
}

function normalizeForPlatform(target) {
  const normalized = normalizeMsysDrivePath(stripWinExtendedPrefix(target));
  const resolved = path.resolve(normalized);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * 校验目标路径是否在词法解析上严格等于或位于 rootDir 内部（防 prefix 碰撞与 Windows 大小写绕过）。
 */
export function isSameOrInside(rootDir, targetPath) {
  if (typeof rootDir !== "string" || typeof targetPath !== "string") return false;
  if (!rootDir.trim() || !targetPath.trim()) return false;
  const rel = path.relative(normalizeForPlatform(rootDir), normalizeForPlatform(targetPath));
  return (
    rel === "" ||
    (rel !== ".." &&
      !rel.startsWith(`..${path.sep}`) &&
      !rel.startsWith("../") &&
      !rel.startsWith("..\\") &&
      !path.isAbsolute(rel))
  );
}

/**
 * 校验原始路径字符串的语法安全性：
 * 阻断 NUL 字节、Windows 无斜杠盘符、可选 UNC、NTFS ADS（:）、段尾点/空格以及 Windows 保留设备名。
 */
export function assertSafePathSegments(rawPath, options = {}) {
  if (typeof rawPath !== "string") {
    throw new Error("Path validation failed: path must be a string");
  }
  if (rawPath.includes("\0")) {
    throw new Error("Path validation failed: NUL byte rejected");
  }
  if (/[\t\r\n]/.test(rawPath)) {
    throw new Error("Path validation failed: control character rejected");
  }

  const allowEmpty = options.allowEmpty === true;
  const allowAbsolute = options.allowAbsolute !== false;
  const allowDrivePrefix = options.allowDrivePrefix ?? allowAbsolute;
  const rejectUnc = options.rejectUnc ?? !allowAbsolute;
  const rejectTraversal = options.rejectTraversal === true;

  const strippedPath = normalizeMsysDrivePath(stripWinExtendedPrefix(rawPath));

  if (!allowEmpty && !strippedPath.trim()) {
    throw new Error("Path validation failed: empty target");
  }
  if (WINDOWS_BARE_DRIVE_RE.test(strippedPath)) {
    throw new Error(`Path validation failed: drive-relative path rejected (${rawPath})`);
  }
  if (rejectUnc && UNC_PREFIX_RE.test(strippedPath)) {
    throw new Error(`Path validation failed: UNC path rejected (${rawPath})`);
  }
  if (!allowDrivePrefix && WINDOWS_DRIVE_PREFIX_RE.test(strippedPath)) {
    throw new Error(`Path validation failed: drive path rejected (${rawPath})`);
  }
  if (!allowAbsolute && (strippedPath.startsWith("/") || strippedPath.startsWith("\\"))) {
    throw new Error(`Path escapes sandbox root (absolute path rejected): ${rawPath}`);
  }

  let body = strippedPath;
  if (UNC_PREFIX_RE.test(body)) {
    body = body.slice(2);
  } else if (WINDOWS_DRIVE_PREFIX_RE.test(body)) {
    body = body.slice(2);
  }

  const cleanSegments = [];
  for (const seg of normalizeSlashes(body).split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (rejectTraversal) {
        throw new Error(`Path traversal is forbidden: ${rawPath}`);
      }
      continue;
    }
    if (seg.includes(":")) {
      throw new Error(`Path validation failed: alternate data stream rejected (${seg})`);
    }
    if (/[. ]$/.test(seg)) {
      throw new Error(`Path validation failed: trailing dot or space rejected (${seg})`);
    }
    if (WINDOWS_RESERVED_DEVICE_RE.test(seg)) {
      throw new Error(`Path validation failed: Windows reserved device name rejected (${seg})`);
    }
    cleanSegments.push(seg);
  }
  return cleanSegments;
}

function lstatOrMissing(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    // 非 ENOENT 系统调用失败必须 fail-closed 直接上抛
    throw err;
  }
}

function resolveRootRealState(resolvedRoot) {
  const directStat = lstatOrMissing(resolvedRoot);
  if (directStat) {
    return {
      realRoot: stripWinExtendedPrefix(fs.realpathSync.native(resolvedRoot)),
      rootExists: true
    };
  }

  // root 尚未在磁盘创建时，从文件系统根逐段向下 lstatSync（绝不用会跳过悬空链接的 existsSync 上溯）
  const parsed = path.parse(resolvedRoot);
  const rootPrefix = parsed.root || path.sep;
  const rootSegs = resolvedRoot.slice(rootPrefix.length).split(path.sep).filter(Boolean);
  let cursor = rootPrefix;
  for (let idx = 0; idx < rootSegs.length; idx += 1) {
    const next = path.join(cursor, rootSegs[idx]);
    const st = lstatOrMissing(next);
    if (!st) {
      const canonicalCursor = stripWinExtendedPrefix(fs.realpathSync.native(cursor));
      return {
        realRoot: path.join(canonicalCursor, ...rootSegs.slice(idx)),
        rootExists: false
      };
    }
    if (st.isSymbolicLink()) {
      cursor = stripWinExtendedPrefix(fs.realpathSync.native(next));
    } else {
      cursor = next;
    }
  }
  return {
    realRoot: stripWinExtendedPrefix(fs.realpathSync.native(cursor)),
    rootExists: false
  };
}

function mapAliasIntoRealRoot(candidateAbs, resolvedRoot, realRoot) {
  if (isSameOrInside(realRoot, candidateAbs)) {
    return candidateAbs;
  }
  if (resolvedRoot && isSameOrInside(resolvedRoot, candidateAbs)) {
    const rel = path.relative(resolvedRoot, candidateAbs);
    return rel ? path.join(realRoot, rel) : realRoot;
  }

  const normalizedCandidate = path.resolve(stripWinExtendedPrefix(candidateAbs));
  const parsed = path.parse(normalizedCandidate);
  const rootPrefix = parsed.root || path.sep;
  const segs = normalizedCandidate.slice(rootPrefix.length).split(path.sep).filter(Boolean);
  const normRealRoot = normalizeForPlatform(realRoot);

  let cursor = rootPrefix;
  for (let idx = 0; idx < segs.length; idx += 1) {
    const nextPath = path.join(cursor, segs[idx]);
    const st = lstatOrMissing(nextPath);
    if (!st) break;

    let canonicalNext;
    try {
      canonicalNext = stripWinExtendedPrefix(fs.realpathSync.native(nextPath));
    } catch {
      break;
    }

    if (normalizeForPlatform(canonicalNext) === normRealRoot) {
      // 仅当该节点本身非符号链接/junction 时才视为同一真实根目录（阻断 sibling-alias -> realRoot 绕过）
      if (st.isSymbolicLink()) break;
      const tail = segs.slice(idx + 1);
      return tail.length > 0 ? path.join(realRoot, ...tail) : realRoot;
    }

    if (!isSameOrInside(canonicalNext, realRoot)) {
      break;
    }
    cursor = nextPath;
  }

  return candidateAbs;
}

function parsePathWalkStart(rawPath, defaultCursor, defaultInSandbox, resolvedRoot, realRoot, errorMsg) {
  const stripped = normalizeMsysDrivePath(stripWinExtendedPrefix(rawPath));
  const normSlashed = normalizeSlashes(stripped);
  const isAbs =
    PORTABLE_ABSOLUTE_RE.test(stripped) || stripped.startsWith("/") || stripped.startsWith("\\");

  if (!isAbs) {
    return { cursor: defaultCursor, inSandbox: defaultInSandbox, rawSegs: normSlashed.split("/") };
  }
  if (PORTABLE_ABSOLUTE_RE.test(stripped) && process.platform !== "win32" && !stripped.startsWith("/")) {
    throw new Error(errorMsg);
  }

  const normResolvedRoot = normalizeForPlatform(resolvedRoot);
  const normRealRoot = normalizeForPlatform(realRoot);
  let cursor;
  let rawSegs;

  if (UNC_PREFIX_RE.test(stripped)) {
    const uncParts = normalizeSlashes(stripped.slice(2)).split("/").filter(Boolean);
    if (uncParts.length < 2) {
      throw new Error(errorMsg);
    }
    cursor = `\\\\${uncParts[0]}\\${uncParts[1]}`;
    rawSegs = uncParts.slice(2);
  } else if (WINDOWS_DRIVE_PREFIX_RE.test(stripped)) {
    cursor = `${stripped.slice(0, 2).toUpperCase()}${path.sep}`;
    rawSegs = normalizeSlashes(stripped.slice(2).replace(/^[\\/]+/, "")).split("/");
  } else {
    cursor = path.parse(resolvedRoot).root;
    rawSegs = normalizeSlashes(stripped.replace(/^[\\/]+/, "")).split("/");
  }

  const normCursor = normalizeForPlatform(cursor);
  const inSandbox = normCursor === normResolvedRoot || normCursor === normRealRoot;
  if (inSandbox) cursor = realRoot;
  return { cursor, inSandbox, rawSegs };
}

function walkSegmentsFromCursor(
  rawSegs,
  startCursor,
  startInSandbox,
  resolvedRoot,
  realRoot,
  rawForError,
  state,
  { allowOutsideWalk = false, isSymlinkTarget = false } = {}
) {
  const normResolvedRoot = normalizeForPlatform(resolvedRoot);
  const normRealRoot = normalizeForPlatform(realRoot);
  const escapeMsg = `${isSymlinkTarget ? "Symlink" : "Path"} escapes sandbox root: ${rawForError}`;

  let cursor = startCursor;
  let inSandbox = startInSandbox;

  for (const seg of rawSegs) {
    if (!seg || seg === ".") continue;

    if (!inSandbox) {
      if (seg === "..") {
        if (!allowOutsideWalk) {
          throw new Error(escapeMsg);
        }
        cursor = path.dirname(cursor);
      } else {
        const nextPath = path.join(cursor, seg);
        if (normalizeForPlatform(nextPath) === normResolvedRoot) {
          cursor = realRoot;
          inSandbox = true;
          continue;
        }
        const st = lstatOrMissing(nextPath);
        if (!allowOutsideWalk) {
          if (!st) {
            throw new Error(escapeMsg);
          }
          let canonicalNext;
          try {
            canonicalNext = stripWinExtendedPrefix(fs.realpathSync.native(nextPath));
          } catch {
            // catch-ok: realpath failure on outside symlink prefix fails closed as escape
            throw new Error(escapeMsg);
          }
          if (normalizeForPlatform(canonicalNext) === normRealRoot) {
            // 仅当该节点本身非符号链接/junction 时才视为同一真实根目录（阻断 sibling-alias -> realRoot 绕过）
            if (st.isSymbolicLink()) {
              throw new Error(escapeMsg);
            }
            cursor = realRoot;
            inSandbox = true;
            continue;
          }
          if (!isSameOrInside(canonicalNext, realRoot)) {
            throw new Error(escapeMsg);
          }
          cursor = nextPath;
          continue;
        }

        if (st) {
          let canonicalNext = null;
          try {
            canonicalNext = stripWinExtendedPrefix(fs.realpathSync.native(nextPath));
          } catch {
            // catch-ok: unreadable or dangling segment outside root falls back to lexical path
            canonicalNext = null;
          }
          if (canonicalNext) {
            if (st.isSymbolicLink() && isSameOrInside(realRoot, canonicalNext)) {
              throw new Error(escapeMsg);
            }
            cursor = canonicalNext;
          } else {
            cursor = nextPath;
          }
        } else {
          cursor = nextPath;
        }
      }
      const normCursor = normalizeForPlatform(cursor);
      if (normCursor === normResolvedRoot || normCursor === normRealRoot) {
        cursor = realRoot;
        inSandbox = true;
      } else if (isSameOrInside(realRoot, cursor)) {
        inSandbox = true;
      }
      continue;
    }

    if (seg === "..") {
      const parentDir = path.dirname(cursor);
      if (!isSameOrInside(realRoot, parentDir)) {
        throw new Error(escapeMsg);
      }
      cursor = parentDir;
      continue;
    }

    const nextPath = path.join(cursor, seg);
    if (!isSameOrInside(realRoot, nextPath)) {
      throw new Error(escapeMsg);
    }
    const st = lstatOrMissing(nextPath);
    if (!st) {
      cursor = nextPath;
      continue;
    }
    if (st.isSymbolicLink()) {
      state.depth += 1;
      if (state.depth > state.maxDepth) {
        throw new Error(`Symlink resolution exceeded maximum depth: ${rawForError}`);
      }
      // 即使目标不存在（悬空符号链接 / junction），readlinkSync 仍会返回真实目标并逐段验边界
      const rawLink = stripWinExtendedPrefix(fs.readlinkSync(nextPath));
      cursor = resolveSymlinkTargetInsideRoot(rawLink, cursor, resolvedRoot, realRoot, rawForError, state);
    } else {
      cursor = nextPath;
    }
  }

  if (!inSandbox || !isSameOrInside(realRoot, cursor)) {
    throw new Error(escapeMsg);
  }
  return cursor;
}

function resolveSymlinkTargetInsideRoot(rawLink, baseDir, resolvedRoot, realRoot, rawForError, state) {
  const escapeMsg = `Symlink escapes sandbox root: ${rawForError}`;
  const start = parsePathWalkStart(rawLink, baseDir, true, resolvedRoot, realRoot, escapeMsg);
  return walkSegmentsFromCursor(
    start.rawSegs,
    start.cursor,
    start.inSandbox,
    resolvedRoot,
    realRoot,
    rawForError,
    state,
    { allowOutsideWalk: false, isSymlinkTarget: true }
  );
}

function resolveInsideRealRoot(candidateAbs, realRoot, rawForError, state) {
  const resolvedRoot = state?.resolvedRoot ?? realRoot;
  const mappedCandidate = mapAliasIntoRealRoot(candidateAbs, resolvedRoot, realRoot);
  if (!isSameOrInside(realRoot, mappedCandidate)) {
    throw new Error(`Symlink escapes sandbox root: ${rawForError}`);
  }
  const rel = path.relative(realRoot, mappedCandidate);
  if (!rel) return realRoot;

  const segments = rel.split(path.sep).filter(Boolean);
  let cursor = realRoot;

  for (let idx = 0; idx < segments.length; idx += 1) {
    const nextPath = path.join(cursor, segments[idx]);
    const st = lstatOrMissing(nextPath);
    if (!st) {
      // 该段尚不存在（且已通过 lstatSync 确认非悬空符号链接），余下新路径严格拼接并校验归属
      const remaining = path.join(cursor, ...segments.slice(idx));
      if (!isSameOrInside(realRoot, remaining)) {
        throw new Error(`Symlink escapes sandbox root: ${rawForError}`);
      }
      return remaining;
    }

    if (st.isSymbolicLink()) {
      state.depth += 1;
      if (state.depth > state.maxDepth) {
        throw new Error(`Symlink resolution exceeded maximum depth: ${rawForError}`);
      }
      // 即使目标不存在（悬空符号链接 / junction），readlinkSync 仍会返回真实目标并逐段验边界（防 sub/out/../target 词法折叠绕过）
      const rawTarget = stripWinExtendedPrefix(fs.readlinkSync(nextPath));
      cursor = resolveSymlinkTargetInsideRoot(rawTarget, cursor, resolvedRoot, realRoot, rawForError, state);
    } else {
      cursor = nextPath;
    }
  }

  return cursor;
}

function validateDotDotIntermediateSegments(rawTarget, resolvedRoot, realRoot, maxDepth) {
  const stripped = normalizeMsysDrivePath(stripWinExtendedPrefix(rawTarget));
  const normSlashed = normalizeSlashes(stripped);
  if (!normSlashed.split("/").includes("..")) {
    return null;
  }

  const state = { depth: 0, maxDepth, resolvedRoot };
  const escapeMsg = `Path escapes sandbox root: ${rawTarget}`;
  const start = parsePathWalkStart(stripped, realRoot, true, resolvedRoot, realRoot, escapeMsg);
  return walkSegmentsFromCursor(
    start.rawSegs,
    start.cursor,
    start.inSandbox,
    resolvedRoot,
    realRoot,
    rawTarget,
    state,
    { allowOutsideWalk: true, isSymlinkTarget: false }
  );
}

/**
 * 自 rootAbs 起逐段向下执行 fs.lstatSync 与递归 fs.readlinkSync 解析真实路径（fail-closed）。
 * 即使目标或中间段为悬空符号链接，只要指向 rootAbs 之外即立即拦截抛错。
 */
export function resolveSafeRealPath(targetAbs, rootAbs, options = {}) {
  if (typeof targetAbs !== "string" || !targetAbs.trim() || typeof rootAbs !== "string" || !rootAbs.trim()) {
    throw new Error("Path validation failed: empty target or root");
  }
  if (targetAbs.includes("\0") || rootAbs.includes("\0")) {
    throw new Error("Path validation failed: NUL byte rejected");
  }

  const maxDepth =
    Number.isInteger(options.maxSymlinkDepth) && options.maxSymlinkDepth > 0
      ? options.maxSymlinkDepth
      : DEFAULT_MAX_SYMLINK_DEPTH;

  const normalizedRoot = normalizeMsysDrivePath(stripWinExtendedPrefix(rootAbs));
  const normalizedTarget = normalizeMsysDrivePath(stripWinExtendedPrefix(targetAbs));
  const resolvedRoot = path.resolve(normalizedRoot);
  const resolvedTarget = path.resolve(resolvedRoot, normalizedTarget);
  const { realRoot, rootExists } = resolveRootRealState(resolvedRoot);

  // 含 `..` 的原始路径必须先逐级核验已存在中间段不得经 symlink 出界，并直接复用真实解析出的 cursor
  if (rootExists) {
    const walkedRealPath = validateDotDotIntermediateSegments(normalizedTarget, resolvedRoot, realRoot, maxDepth);
    if (walkedRealPath !== null) {
      return walkedRealPath;
    }
  }

  const candidateInsideRealRoot = mapAliasIntoRealRoot(resolvedTarget, resolvedRoot, realRoot);
  if (!isSameOrInside(realRoot, candidateInsideRealRoot)) {
    throw new Error(`Path escapes sandbox root: ${targetAbs}`);
  }

  if (!rootExists) {
    return candidateInsideRealRoot;
  }

  return resolveInsideRealRoot(candidateInsideRealRoot, realRoot, targetAbs, {
    depth: 0,
    maxDepth,
    resolvedRoot
  });
}

/**
 * 综合语法段校验、词法边界检查与逐段符号链接真实路径校验，确保目标绝对无法越出 rootDir。
 */
export function assertPathInsideBase(targetPath, rootDir, options = {}) {
  if (typeof rootDir !== "string" || !rootDir.trim()) {
    throw new Error("Path validation failed: empty target or root");
  }
  if (rootDir.includes("\0")) {
    throw new Error("Path validation failed: NUL byte rejected");
  }

  assertSafePathSegments(targetPath, options);

  const normalizedRoot = normalizeMsysDrivePath(stripWinExtendedPrefix(rootDir));
  const normalizedTarget = normalizeMsysDrivePath(stripWinExtendedPrefix(targetPath));
  const resolvedRoot = path.resolve(normalizedRoot);
  const isPortableAbs = PORTABLE_ABSOLUTE_RE.test(normalizedTarget);
  if (isPortableAbs && process.platform !== "win32" && !normalizedTarget.startsWith("/")) {
    throw new Error(`Path escapes sandbox root: ${targetPath}`);
  }

  const resolvedTarget = isPortableAbs
    ? path.resolve(normalizedTarget)
    : path.resolve(resolvedRoot, normalizedTarget);

  const { realRoot, rootExists } = resolveRootRealState(resolvedRoot);
  const mappedTarget = mapAliasIntoRealRoot(resolvedTarget, resolvedRoot, realRoot);

  if (!isSameOrInside(resolvedRoot, resolvedTarget) && !isSameOrInside(realRoot, mappedTarget)) {
    throw new Error(`Path escapes sandbox root: ${targetPath}`);
  }

  // 在传给 resolveSafeRealPath(resolvedTarget, ...)（已词法折叠 `..`）之前，先按原始 targetPath 逐段核验 `..` 前置 symlink
  let realPath = null;
  if (rootExists) {
    const maxDepth =
      Number.isInteger(options.maxSymlinkDepth) && options.maxSymlinkDepth > 0
        ? options.maxSymlinkDepth
        : DEFAULT_MAX_SYMLINK_DEPTH;
    realPath = validateDotDotIntermediateSegments(normalizedTarget, resolvedRoot, realRoot, maxDepth);
  }
  if (realPath === null) {
    realPath = resolveSafeRealPath(resolvedTarget, resolvedRoot, options);
  }
  const rel = isSameOrInside(resolvedRoot, resolvedTarget)
    ? normalizeSlashes(path.relative(resolvedRoot, resolvedTarget))
    : normalizeSlashes(path.relative(realRoot, mappedTarget));

  return {
    root: resolvedRoot,
    absPath: resolvedTarget,
    realPath,
    relPath: rel || (options.rootRelPath ?? ".")
  };
}
