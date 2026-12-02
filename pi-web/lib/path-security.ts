import { realpathSync } from "fs";
import path from "path";
import { isWindowsAbsolutePath } from "./paths";

const DRIVE_ABS_RE = /^[a-zA-Z]:[\\/]/;
const DRIVE_REL_RE = /^[a-zA-Z]:(?![\\/])/;
const UNC_OR_DEVICE_RE = /^(?:\\\\|\/\/|\\\/|\/\\)/;
const CONTROL_CHAR_RE = /[\x00-\x1f]/;
const WINDOWS_ILLEGAL_SEGMENT_CHAR_RE = /[<>:"|?*]/;

export function isUncPath(filePath: string): boolean {
  return UNC_OR_DEVICE_RE.test(filePath);
}

export function isDriveRelativePath(filePath: string): boolean {
  return DRIVE_REL_RE.test(filePath);
}

function isAbsoluteNonUncPath(filePath: string): boolean {
  if (isUncPath(filePath) || isDriveRelativePath(filePath)) return false;
  return filePath.startsWith("/") || DRIVE_ABS_RE.test(filePath);
}

/**
 * Detect Windows path-spoofing and malformed path inputs:
 * - NUL bytes and ASCII control characters
 * - UNC and device namespace paths (`\\server\share`, `//server/share`, `\\?\...`)
 * - Drive-relative paths (`C:foo`) and non-absolute relative paths
 * - Trailing dot/space spoofing in any non-traversal segment (`foo.`, `foo `, `dir./a`, `...`)
 * - Windows colon / alternate-data-stream characters inside non-drive segments
 */
export function hasUnsafePathInput(filePath: string, windowsRules = process.platform === "win32"): boolean {
  if (!filePath || typeof filePath !== "string") return true;
  if (CONTROL_CHAR_RE.test(filePath)) return true;
  if (isUncPath(filePath) || isDriveRelativePath(filePath)) return true;
  if (!isAbsoluteNonUncPath(filePath)) return true;

  const remainder = DRIVE_ABS_RE.test(filePath) ? filePath.slice(2) : filePath;
  const checkWindowsChars = windowsRules || DRIVE_ABS_RE.test(filePath);
  for (const segment of remainder.split(/[\\/]/)) {
    if (!segment || segment === "." || segment === "..") continue;
    if (/[.\s]$/.test(segment)) return true;
    if (checkWindowsChars && WINDOWS_ILLEGAL_SEGMENT_CHAR_RE.test(segment)) return true;
  }
  return false;
}

/**
 * Lexical containment check. Accepts either canonical form on both sides: it
 * re-resolves through path.win32/path.posix and case-folds on Windows, so
 * separator style and drive-letter case never decide the answer.
 *
 * Explicitly rejects NUL bytes, control chars, UNC/device paths,
 * drive-relative paths, relative paths, and trailing dot/space spoofing.
 */
export function isPathWithinRoots(target: string, roots: Set<string>): boolean {
  if (hasUnsafePathInput(target)) return false;
  for (const root of roots) {
    if (hasUnsafePathInput(root)) continue;
    const useWindowsRules = isWindowsAbsolutePath(target) || isWindowsAbsolutePath(root);
    if (useWindowsRules && hasUnsafePathInput(target, true)) return false;
    const resolver = useWindowsRules ? path.win32 : path;
    const sep = useWindowsRules ? "\\" : path.sep;
    const normalized = resolver.resolve(target);
    const normalizedRoot = resolver.resolve(root);
    const comparable = useWindowsRules ? normalized.toLowerCase() : normalized;
    const comparableRoot = useWindowsRules ? normalizedRoot.toLowerCase() : normalizedRoot;
    const rootWithSep = comparableRoot.endsWith(sep) ? comparableRoot : comparableRoot + sep;
    if (comparable === comparableRoot || comparable.startsWith(rootWithSep)) return true;
  }
  return false;
}

export function isExistingPathWithinRoots(target: string, roots: Set<string>): boolean {
  if (!isPathWithinRoots(target, roots)) return false;

  let realTarget: string;
  try {
    realTarget = realpathSync(target);
  } catch {
    return false;
  }

  const realRoots = new Set<string>();
  for (const root of roots) {
    if (hasUnsafePathInput(root)) continue;
    try {
      realRoots.add(realpathSync(root));
    } catch {
      // Ignore stale roots derived from removed sessions or worktrees.
    }
  }
  return isPathWithinRoots(realTarget, realRoots);
}
