import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { assertPathInsideBase } from "#protocol/path-safety";
import type { GitImageDiffResult, GitImageDiffSide } from "../shared/protocol.js";

export const MAX_IMAGE_DIFF_BYTES = 5 * 1024 * 1024;

const IMAGE_MIME_BY_EXT = new Map<string, string>([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".svg", "image/svg+xml"]
]);

/** 根据文件扩展名返回受支持的图片 MIME 类型（支持 png/jpg/jpeg/webp/svg） */
export function getSupportedImageMime(filePath: string): string | null {
  const ext = path.extname(String(filePath ?? "").trim()).toLowerCase();
  return IMAGE_MIME_BY_EXT.get(ext) ?? null;
}

/** 判断文件路径是否为支持图片 Diff 预览的图片格式 */
export function isSupportedImageDiffPath(filePath: string): boolean {
  return getSupportedImageMime(filePath) !== null;
}

function validateRepoRelativeImagePath(cwd: string, rawPath: string): { relPath: string; realPath: string; mimeType: string | null } {
  const checked = assertPathInsideBase(rawPath, cwd, {
    allowAbsolute: false,
    rejectTraversal: true,
    rejectUnc: true
  });
  const posixRel = checked.relPath.replace(/\\/g, "/");
  if (!posixRel || posixRel === "." || posixRel === ".git" || posixRel.startsWith(".git/")) {
    throw new Error(`Invalid repository relative image path: ${rawPath}`);
  }
  return {
    relPath: posixRel,
    realPath: checked.realPath,
    mimeType: getSupportedImageMime(posixRel)
  };
}

function extractImageDimensions(buf: Buffer, mimeType: string): { width?: number; height?: number } {
  if (mimeType === "image/png" && buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (mimeType === "image/jpeg" && buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) {
        i += 1;
        continue;
      }
      const marker = buf[i + 1];
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker >= 0xc0 && marker <= 0xc3) {
        return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
      }
      const segLen = buf.readUInt16BE(i + 2);
      if (segLen < 2) break;
      i += 2 + segLen;
    }
  }
  if (mimeType === "image/webp" && buf.length >= 30 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    const chunk = buf.toString("ascii", 12, 16);
    if (chunk === "VP8X" && buf.length >= 30) {
      return {
        width: 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16)),
        height: 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16))
      };
    }
    if (chunk === "VP8 " && buf.length >= 30) {
      return {
        width: buf.readUInt16LE(26) & 0x3fff,
        height: buf.readUInt16LE(28) & 0x3fff
      };
    }
    if (chunk === "VP8L" && buf.length >= 25) {
      const bits = buf.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
  }
  if (mimeType === "image/svg+xml") {
    const head = buf.subarray(0, Math.min(buf.length, 4096)).toString("utf8");
    const svgMatch = /<svg\b([^>]*)>/i.exec(head);
    if (svgMatch) {
      const attrs = svgMatch[1];
      const wMatch = /\bwidth\s*=\s*["']\s*([0-9]+(?:\.[0-9]+)?)(?:px)?\s*["']/i.exec(attrs);
      const hMatch = /\bheight\s*=\s*["']\s*([0-9]+(?:\.[0-9]+)?)(?:px)?\s*["']/i.exec(attrs);
      if (wMatch && hMatch) {
        return { width: Math.round(Number(wMatch[1])), height: Math.round(Number(hMatch[1])) };
      }
      const vbMatch = /\bviewBox\s*=\s*["']\s*[+-]?[0-9.]+\s+[+-]?[0-9.]+\s+([0-9.]+)\s+([0-9.]+)\s*["']/i.exec(attrs);
      if (vbMatch) {
        return { width: Math.round(Number(vbMatch[1])), height: Math.round(Number(vbMatch[2])) };
      }
    }
  }
  return {};
}

function encodeImageSide(buf: Buffer, mimeType: string): GitImageDiffSide {
  if (buf.length > MAX_IMAGE_DIFF_BYTES) {
    return { dataUri: "", mimeType, bytes: buf.length, tooLarge: true };
  }
  const dims = extractImageDimensions(buf, mimeType);
  return {
    dataUri: `data:${mimeType};base64,${buf.toString("base64")}`,
    mimeType,
    bytes: buf.length,
    ...(dims.width ? { width: dims.width } : {}),
    ...(dims.height ? { height: dims.height } : {})
  };
}

function readHeadImageSide(cwd: string, relPath: string, mimeType: string): GitImageDiffSide | null {
  let blobSize = -1;
  try {
    const sizeOut = execFileSync("git", ["cat-file", "-s", `HEAD:${relPath}`], {
      cwd,
      encoding: "utf8",
      windowsHide: true,
      timeout: 5000,
      stdio: ["ignore", "pipe", "pipe"]
    }).trim();
    const parsed = Number(sizeOut);
    if (Number.isFinite(parsed) && parsed >= 0) blobSize = parsed;
  } catch {
    // catch-ok: HEAD 中不存在该文件或仓库尚未建立首个提交时视为修改前无旧图
    return null;
  }

  if (blobSize > MAX_IMAGE_DIFF_BYTES) {
    return { dataUri: "", mimeType, bytes: blobSize, tooLarge: true };
  }

  try {
    const buf = execFileSync("git", ["show", `HEAD:${relPath}`], {
      cwd,
      encoding: "buffer",
      maxBuffer: MAX_IMAGE_DIFF_BYTES + 4096,
      windowsHide: true,
      timeout: 5000,
      stdio: ["ignore", "pipe", "pipe"]
    });
    return encodeImageSide(buf, mimeType);
  } catch {
    // catch-ok: git show 读取失败时降级返回 null（避免阻断差异面板加载）
    return null;
  }
}

function readWorkingImageSide(realPath: string, mimeType: string): GitImageDiffSide | null {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(realPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw err;
  }
  if (!st.isFile()) return null;
  if (st.size > MAX_IMAGE_DIFF_BYTES) {
    return { dataUri: "", mimeType, bytes: st.size, tooLarge: true };
  }
  const buf = fs.readFileSync(realPath);
  return encodeImageSide(buf, mimeType);
}

/**
 * 安全读取 Git 工作区与 `HEAD` 版本的图片内容并编码为 base64 data URI（SVG 严格走 `data:image/svg+xml;base64,...` 防止 XSS）。
 */
export function readGitImageDiff(params: {
  cwd: string;
  filePath: string;
  oldPath?: string;
}): GitImageDiffResult {
  const cwd = path.resolve(String(params?.cwd ?? ""));
  const currentTarget = validateRepoRelativeImagePath(cwd, String(params?.filePath ?? ""));
  const oldTarget = params?.oldPath?.trim()
    ? validateRepoRelativeImagePath(cwd, params.oldPath)
    : null;

  const afterMime = currentTarget.mimeType;
  const beforeMime = oldTarget ? oldTarget.mimeType : afterMime;
  if (!afterMime && !beforeMime) {
    return {
      filePath: currentTarget.relPath,
      ...(oldTarget ? { oldPath: oldTarget.relPath } : {}),
      supported: false,
      before: null,
      after: null
    };
  }

  const headPath = oldTarget ? oldTarget.relPath : currentTarget.relPath;
  const before = beforeMime ? readHeadImageSide(cwd, headPath, beforeMime) : null;
  const after = afterMime ? readWorkingImageSide(currentTarget.realPath, afterMime) : null;
  const tooLarge = Boolean(before?.tooLarge || after?.tooLarge);

  return {
    filePath: currentTarget.relPath,
    ...(oldTarget ? { oldPath: oldTarget.relPath } : {}),
    supported: true,
    ...(tooLarge ? { tooLarge: true } : {}),
    before,
    after
  };
}
