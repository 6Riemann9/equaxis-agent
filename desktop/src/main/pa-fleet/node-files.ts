import fs from "node:fs";
import path from "node:path";
import { assertPathInsideBase, isSameOrInside } from "#protocol/path-safety";
import { redactSecretText } from "#protocol/secrets";
import type {
  FileReadResult,
  FileTreeNode,
  PaRemoteFilesListResult,
  PaRemoteReadFileResult
} from "../../shared/protocol.js";
import { resolveNearestCanonicalPath } from "./shared.js";

const IGNORE_TREE_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "target",
  ".next",
  ".wrangler",
  ".cache",
  "build",
  ".turbo"
]);

const MAX_DIR_ENTRIES = 200;
const MAX_TOTAL_NODES = 600;
const TEXT_MAX_BYTES = 256 * 1024;
/** 控制 JSON Base64 Data URL 总体积稳定低于 512 KiB WS 帧预算 */
const MEDIA_MAX_BYTES = 350 * 1024;

type RichMediaKind = NonNullable<FileReadResult["mediaKind"]>;

interface MediaSpec {
  kind: RichMediaKind;
  mime: string;
}

const REMOTE_MEDIA_FORMATS: Record<string, MediaSpec> = {
  png: { kind: "image", mime: "image/png" },
  jpg: { kind: "image", mime: "image/jpeg" },
  jpeg: { kind: "image", mime: "image/jpeg" },
  gif: { kind: "image", mime: "image/gif" },
  webp: { kind: "image", mime: "image/webp" },
  bmp: { kind: "image", mime: "image/bmp" },
  ico: { kind: "image", mime: "image/x-icon" },
  avif: { kind: "image", mime: "image/avif" },
  pdf: { kind: "pdf", mime: "application/pdf" },
  mp3: { kind: "audio", mime: "audio/mpeg" },
  wav: { kind: "audio", mime: "audio/wav" },
  ogg: { kind: "audio", mime: "audio/ogg" },
  m4a: { kind: "audio", mime: "audio/mp4" },
  mp4: { kind: "video", mime: "video/mp4" },
  webm: { kind: "video", mime: "video/webm" }
};

function resolveMediaSpec(filePath: string): MediaSpec | null {
  const ext = path.extname(filePath).replace(/^\./, "").toLowerCase();
  return REMOTE_MEDIA_FORMATS[ext] ?? null;
}

function walkWorkspaceDir(
  realRoot: string,
  dirAbs: string,
  depth: number,
  maxDepth: number,
  budget: { count: number; truncated: boolean }
): FileTreeNode[] {
  if (budget.count >= MAX_TOTAL_NODES) {
    budget.truncated = true;
    return [];
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirAbs, { withFileTypes: true });
  } catch {
    // catch-ok: 无权读取个别受限子目录时跳过该目录
    return [];
  }

  const dirs: FileTreeNode[] = [];
  const files: FileTreeNode[] = [];

  for (const entry of entries) {
    if (entry.name === "." || entry.name === "..") continue;
    const rawEntryPath = path.join(dirAbs, entry.name);
    let isDir = entry.isDirectory();
    let isFile = entry.isFile();
    let targetForMeta = rawEntryPath;

    if (entry.isSymbolicLink()) {
      let realLink: string;
      try {
        realLink = fs.realpathSync.native(rawEntryPath);
      } catch {
        // catch-ok: 悬空符号链接忽略
        continue;
      }
      if (!isSameOrInside(realRoot, realLink)) continue;
      try {
        const st = fs.statSync(realLink);
        isDir = st.isDirectory();
        isFile = st.isFile();
        targetForMeta = realLink;
      } catch {
        // catch-ok: 不可访问符号链接目标忽略
        continue;
      }
    }

    if (isDir) {
      if (IGNORE_TREE_DIRS.has(entry.name)) continue;
      const relPosix = path.relative(realRoot, rawEntryPath).replace(/\\/g, "/");
      dirs.push({ name: entry.name, relPath: relPosix, kind: "dir" });
    } else if (isFile) {
      const relPosix = path.relative(realRoot, rawEntryPath).replace(/\\/g, "/");
      let size: number | undefined;
      try {
        size = fs.statSync(targetForMeta).size;
      } catch {
        // catch-ok: stat 失败时不阻断文件条目展示
      }
      files.push({
        name: entry.name,
        relPath: relPosix,
        kind: "file",
        ...(size !== undefined ? { size } : {})
      });
    }
  }

  dirs.sort((a, b) => a.name.localeCompare(b.name));
  files.sort((a, b) => a.name.localeCompare(b.name));
  const merged = [...dirs, ...files];
  if (merged.length > MAX_DIR_ENTRIES) {
    budget.truncated = true;
    merged.length = MAX_DIR_ENTRIES;
  }

  const out: FileTreeNode[] = [];
  for (const node of merged) {
    if (budget.count >= MAX_TOTAL_NODES) {
      budget.truncated = true;
      break;
    }
    budget.count += 1;
    if (node.kind === "dir" && depth < maxDepth) {
      const childAbs = path.resolve(realRoot, node.relPath);
      const children = walkWorkspaceDir(realRoot, childAbs, depth + 1, maxDepth, budget);
      out.push({ ...node, children });
    } else {
      out.push(node);
    }
  }
  return out;
}

/** 安全列出工作区根目录（或子目录）的受控文件树，拦截路径穿越与符号链接逃逸 */
export function listWorkspaceFilesSafe(
  rootDir: string,
  opts?: { dirPath?: string; maxDepth?: number }
): PaRemoteFilesListResult {
  const realRoot = resolveNearestCanonicalPath(rootDir);
  if (!fs.existsSync(realRoot) || !fs.statSync(realRoot).isDirectory()) {
    return {
      ok: false,
      root: realRoot,
      dirPath: "",
      nodes: [],
      error: "Workspace root is not a valid directory"
    };
  }
  const cleanDir = String(opts?.dirPath ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "");
  if (cleanDir.includes("\0")) {
    return { ok: false, root: realRoot, dirPath: "", nodes: [], error: "Invalid dirPath" };
  }

  let candidateDir = realRoot;
  if (cleanDir) {
    try {
      const checked = assertPathInsideBase(cleanDir, realRoot, { allowAbsolute: false });
      candidateDir = checked.realPath;
    } catch (err) {
      return {
        ok: false,
        root: realRoot,
        dirPath: cleanDir,
        nodes: [],
        error: err instanceof Error ? err.message : `Invalid dirPath: ${cleanDir}`
      };
    }
  }
  if (!fs.existsSync(candidateDir) || !fs.statSync(candidateDir).isDirectory()) {
    return {
      ok: false,
      root: realRoot,
      dirPath: cleanDir,
      nodes: [],
      error: `Directory not found: ${cleanDir || "."}`
    };
  }

  const rawDepth = Number(opts?.maxDepth ?? 2);
  const maxDepth = Number.isFinite(rawDepth) ? Math.min(3, Math.max(1, Math.floor(rawDepth))) : 2;
  const budget = { count: 0, truncated: false };
  const nodes = walkWorkspaceDir(realRoot, candidateDir, 1, maxDepth, budget);
  return {
    ok: true,
    root: realRoot,
    dirPath: cleanDir,
    nodes,
    ...(budget.truncated ? { truncated: true } : {})
  };
}

/** 安全读取工作区内单个文本/代码或富媒体文件（防穿越 + 密钥脱敏 + 帧预算封顶） */
export function readWorkspaceFileSafe(
  rootDir: string,
  rawFilePath: string
): PaRemoteReadFileResult {
  const cleanInput = String(rawFilePath ?? "").trim();
  if (!cleanInput || cleanInput.includes("\0")) {
    return { ok: false, error: "filePath is required" };
  }

  const realRoot = resolveNearestCanonicalPath(rootDir);
  let checked: { realPath: string; relPath: string };
  try {
    checked = assertPathInsideBase(cleanInput, realRoot, { allowAbsolute: true });
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : `Invalid filePath: ${cleanInput}`
    };
  }
  const relPosix = checked.relPath.replace(/\\/g, "/");
  if (!relPosix || relPosix === ".") {
    return { ok: false, error: "filePath must reference a file inside workspace" };
  }
  const normalizedTarget = checked.realPath;
  if (!fs.existsSync(normalizedTarget)) {
    return { ok: false, error: `File not found: ${cleanInput}` };
  }
  const stat = fs.statSync(normalizedTarget);
  if (!stat.isFile()) {
    return { ok: false, error: `Target is not a regular file: ${cleanInput}` };
  }

  const mediaSpec = resolveMediaSpec(relPosix);
  if (mediaSpec) {
    if (stat.size > MEDIA_MAX_BYTES) {
      return {
        ok: true,
        file: {
          relPath: relPosix,
          content: "",
          bytes: stat.size,
          lines: 0,
          truncated: true,
          binary: true,
          mediaKind: mediaSpec.kind,
          mimeType: mediaSpec.mime,
          resolvedRoot: realRoot,
          absPath: normalizedTarget
        }
      };
    }
    const buf = fs.readFileSync(normalizedTarget);
    return {
      ok: true,
      file: {
        relPath: relPosix,
        content: "",
        bytes: buf.length,
        lines: 0,
        truncated: false,
        binary: true,
        mediaKind: mediaSpec.kind,
        mimeType: mediaSpec.mime,
        dataUrl: `data:${mediaSpec.mime};base64,${buf.toString("base64")}`,
        resolvedRoot: realRoot,
        absPath: normalizedTarget
      }
    };
  }

  const readSize = Math.min(stat.size, TEXT_MAX_BYTES);
  const fd = fs.openSync(normalizedTarget, "r");
  let buf = Buffer.alloc(readSize);
  try {
    if (readSize > 0) {
      const actual = fs.readSync(fd, buf, 0, readSize, 0);
      if (actual < readSize) buf = buf.subarray(0, actual);
    }
  } finally {
    fs.closeSync(fd);
  }

  const sampleLen = Math.min(buf.length, 8192);
  let isBinary = false;
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) {
      isBinary = true;
      break;
    }
  }
  if (isBinary) {
    return {
      ok: true,
      file: {
        relPath: relPosix,
        content: "",
        bytes: stat.size,
        lines: 0,
        truncated: stat.size > buf.length,
        binary: true,
        resolvedRoot: realRoot,
        absPath: normalizedTarget
      }
    };
  }

  const scrubbed = redactSecretText(buf.toString("utf8"), { mode: "full" });
  const lines = scrubbed ? scrubbed.split(/\r?\n/).length : 0;
  return {
    ok: true,
    file: {
      relPath: relPosix,
      content: scrubbed,
      bytes: stat.size,
      lines,
      truncated: stat.size > TEXT_MAX_BYTES,
      binary: false,
      resolvedRoot: realRoot,
      absPath: normalizedTarget
    }
  };
}
