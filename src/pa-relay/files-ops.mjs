import fs from "node:fs";
import path from "node:path";
import { assertPathInsideBase, isSameOrInside } from "#protocol/path-safety";
import { redactSecretText } from "#protocol/secrets";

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
const MEDIA_MAX_BYTES = 350 * 1024;

const REMOTE_MEDIA_FORMATS = {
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

function walkDir(realRoot, dirAbs, depth, maxDepth, budget) {
  if (budget.count >= MAX_TOTAL_NODES) {
    budget.truncated = true;
    return [];
  }
  let entries;
  try {
    entries = fs.readdirSync(dirAbs, { withFileTypes: true });
  } catch {
    // catch-ok: 无权访问个别子目录时跳过
    return [];
  }

  const dirs = [];
  const files = [];
  for (const entry of entries) {
    if (entry.name === "." || entry.name === "..") continue;
    const rawEntry = path.join(dirAbs, entry.name);
    let isDir = entry.isDirectory();
    let isFile = entry.isFile();
    let targetMeta = rawEntry;

    if (entry.isSymbolicLink()) {
      let realLink;
      try {
        realLink = fs.realpathSync.native(rawEntry);
      } catch {
        // catch-ok: 悬空符号链接忽略
        continue;
      }
      if (!isSameOrInside(realRoot, realLink)) continue;
      try {
        const st = fs.statSync(realLink);
        isDir = st.isDirectory();
        isFile = st.isFile();
        targetMeta = realLink;
      } catch {
        // catch-ok: 不可访问符号链接忽略
        continue;
      }
    }

    if (isDir) {
      if (IGNORE_TREE_DIRS.has(entry.name)) continue;
      const relPosix = path.relative(realRoot, rawEntry).replace(/\\/g, "/");
      dirs.push({ name: entry.name, relPath: relPosix, kind: "dir" });
    } else if (isFile) {
      const relPosix = path.relative(realRoot, rawEntry).replace(/\\/g, "/");
      let size;
      try {
        size = fs.statSync(targetMeta).size;
      } catch {
        // catch-ok: 读取大小失败时不阻断列出条目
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

  const out = [];
  for (const node of merged) {
    if (budget.count >= MAX_TOTAL_NODES) {
      budget.truncated = true;
      break;
    }
    budget.count += 1;
    if (node.kind === "dir" && depth < maxDepth) {
      const children = walkDir(realRoot, path.resolve(realRoot, node.relPath), depth + 1, maxDepth, budget);
      out.push({ ...node, children });
    } else {
      out.push(node);
    }
  }
  return out;
}

/** CLI Node Uplink 工作区文件树读取 */
export function listNodeWorkspaceFiles(cwd, payload = {}) {
  const realRoot = fs.realpathSync.native(path.resolve(cwd));
  const cleanDir = String(payload.dirPath ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "");
  if (cleanDir.includes("\0")) {
    return { ok: false, root: realRoot, dirPath: "", nodes: [], error: "Invalid dirPath" };
  }

  let candidateDir = realRoot;
  if (cleanDir) {
    const checked = assertPathInsideBase(cleanDir, realRoot, { allowAbsolute: false });
    candidateDir = checked.realPath;
  }
  if (!fs.existsSync(candidateDir) || !fs.statSync(candidateDir).isDirectory()) {
    return { ok: false, root: realRoot, dirPath: cleanDir, nodes: [], error: `Directory not found: ${cleanDir}` };
  }

  const rawDepth = Number(payload.maxDepth ?? 2);
  const maxDepth = Number.isFinite(rawDepth) ? Math.min(3, Math.max(1, Math.floor(rawDepth))) : 2;
  const budget = { count: 0, truncated: false };
  const nodes = walkDir(realRoot, candidateDir, 1, maxDepth, budget);
  return {
    ok: true,
    root: realRoot,
    dirPath: cleanDir,
    nodes,
    ...(budget.truncated ? { truncated: true } : {})
  };
}

/** CLI Node Uplink 工作区单文件与富媒体读取 */
export function readNodeWorkspaceFile(cwd, rawFilePath) {
  const cleanInput = String(rawFilePath ?? "").trim();
  if (!cleanInput || cleanInput.includes("\0")) {
    return { ok: false, error: "filePath is required" };
  }
  const checked = assertPathInsideBase(cleanInput, cwd, { allowAbsolute: true });
  const relPosix = checked.relPath.replace(/\\/g, "/");
  if (!relPosix || relPosix === ".") {
    return { ok: false, error: "filePath must reference a file inside workspace" };
  }
  if (!fs.existsSync(checked.realPath)) {
    return { ok: false, error: `File not found: ${cleanInput}` };
  }
  const stat = fs.statSync(checked.realPath);
  if (!stat.isFile()) {
    return { ok: false, error: `Target is not a regular file: ${cleanInput}` };
  }

  const realRoot = fs.realpathSync.native(path.resolve(cwd));
  const ext = path.extname(relPosix).replace(/^\./, "").toLowerCase();
  const mediaSpec = REMOTE_MEDIA_FORMATS[ext] ?? null;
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
          absPath: checked.realPath
        }
      };
    }
    const buf = fs.readFileSync(checked.realPath);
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
        absPath: checked.realPath
      }
    };
  }

  const readSize = Math.min(stat.size, TEXT_MAX_BYTES);
  const fd = fs.openSync(checked.realPath, "r");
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
        absPath: checked.realPath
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
      absPath: checked.realPath
    }
  };
}
