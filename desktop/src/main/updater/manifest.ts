import { assertSha512Base64 } from "./digest.js";
import { parseStrictSemVer } from "./semver.js";
import { AutoUpdaterError, type UpdateArtifactEntry, type UpdateManifest } from "./types.js";

const SAFE_ARTIFACT_NAME_RE = /^[A-Za-z0-9._-]+$/;

export function isSafeArtifactFilename(name: unknown): name is string {
  return (
    typeof name === "string" &&
    name.length > 0 &&
    name.length <= 255 &&
    !name.includes("..") &&
    !name.includes("/") &&
    !name.includes("\\") &&
    !name.startsWith("-") &&
    SAFE_ARTIFACT_NAME_RE.test(name)
  );
}

function cleanYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * 解析 electron-builder 更新元数据（latest*.yml / beta*.yml），防路径穿越与摘要格式畸形。
 */
export function parseUpdateManifestYaml(yamlText: string): UpdateManifest {
  if (typeof yamlText !== "string" || !yamlText.trim()) {
    throw new AutoUpdaterError("ERR_INVALID_MANIFEST", "更新元数据 YAML 不能为空");
  }
  const lines = yamlText.split(/\r?\n/);
  let version = "";
  let mainPath = "";
  let mainSha512 = "";
  let releaseDate: string | undefined;
  const files: Array<Partial<UpdateArtifactEntry>> = [];

  let inFiles = false;
  let currentFile: Partial<UpdateArtifactEntry> | null = null;
  let skipBlockIndent: number | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith("#")) continue;
    if (/^\t/.test(line)) {
      throw new AutoUpdaterError("ERR_INVALID_MANIFEST", `元数据第 ${i + 1} 行包含非法 Tab 缩进`);
    }
    const indent = line.search(/\S/);
    if (skipBlockIndent !== null) {
      if (indent > skipBlockIndent) continue;
      skipBlockIndent = null;
    }

    if (indent === 0) {
      if (currentFile) {
        files.push(currentFile);
        currentFile = null;
      }
      inFiles = false;
      const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line.trim());
      if (!kv) continue;
      const [, key, rest] = kv;
      if (key === "files") {
        inFiles = true;
        continue;
      }
      if (rest === "|" || rest === "|-" || rest === ">" || rest === ">-") {
        skipBlockIndent = 0;
        continue;
      }
      const val = cleanYamlScalar(rest);
      if (key === "version") version = val;
      else if (key === "path") mainPath = val;
      else if (key === "sha512") mainSha512 = val;
      else if (key === "releaseDate") releaseDate = val;
      continue;
    }

    if (inFiles) {
      const trimmed = line.trim();
      if (trimmed.startsWith("- ")) {
        if (currentFile) files.push(currentFile);
        currentFile = {};
        const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(trimmed.slice(2).trim());
        if (kv) {
          const [, k, r] = kv;
          if (k === "url") currentFile.url = cleanYamlScalar(r);
          else if (k === "sha512") currentFile.sha512 = cleanYamlScalar(r);
          else if (k === "size") currentFile.size = Number(cleanYamlScalar(r));
          else if (k === "blockMapSize") currentFile.blockMapSize = Number(cleanYamlScalar(r));
        }
        continue;
      }
      if (currentFile) {
        const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(trimmed);
        if (kv) {
          const [, k, r] = kv;
          if (k === "url") currentFile.url = cleanYamlScalar(r);
          else if (k === "sha512") currentFile.sha512 = cleanYamlScalar(r);
          else if (k === "size") currentFile.size = Number(cleanYamlScalar(r));
          else if (k === "blockMapSize") currentFile.blockMapSize = Number(cleanYamlScalar(r));
        }
      }
    }
  }
  if (currentFile) files.push(currentFile);

  if (!version) {
    throw new AutoUpdaterError("ERR_INVALID_MANIFEST", "更新元数据缺少 version 字段");
  }
  parseStrictSemVer(version);
  if (files.length === 0) {
    throw new AutoUpdaterError("ERR_INVALID_MANIFEST", "更新元数据 files 列表为空");
  }

  const normalizedFiles: UpdateArtifactEntry[] = files.map((entry, idx) => {
    if (!isSafeArtifactFilename(entry.url)) {
      throw new AutoUpdaterError(
        "ERR_INVALID_MANIFEST",
        `files[${idx}].url 包含非法路径或穿越字符: ${String(entry.url ?? "")}`
      );
    }
    if (typeof entry.sha512 !== "string" || !entry.sha512.trim()) {
      throw new AutoUpdaterError("ERR_INVALID_MANIFEST", `files[${idx}] (${entry.url}) 缺少 sha512`);
    }
    const sha512 = assertSha512Base64(entry.sha512, `files[${idx}] (${entry.url})`);
    if (entry.size !== undefined && (!Number.isSafeInteger(entry.size) || entry.size <= 0)) {
      throw new AutoUpdaterError("ERR_INVALID_MANIFEST", `files[${idx}] size 非法`);
    }
    if (
      entry.blockMapSize !== undefined &&
      (!Number.isSafeInteger(entry.blockMapSize) || entry.blockMapSize <= 0)
    ) {
      throw new AutoUpdaterError("ERR_INVALID_MANIFEST", `files[${idx}] blockMapSize 非法`);
    }
    return {
      url: entry.url,
      sha512,
      ...(entry.size !== undefined ? { size: entry.size } : {}),
      ...(entry.blockMapSize !== undefined ? { blockMapSize: entry.blockMapSize } : {})
    };
  });

  if (mainPath && !isSafeArtifactFilename(mainPath)) {
    throw new AutoUpdaterError("ERR_INVALID_MANIFEST", `path 字段存在非法路径穿越: ${mainPath}`);
  }
  if (mainSha512) {
    assertSha512Base64(mainSha512, "manifest.sha512");
  }

  return {
    version,
    files: normalizedFiles,
    path: mainPath || normalizedFiles[0].url,
    sha512: mainSha512 || normalizedFiles[0].sha512,
    releaseDate
  };
}

/**
 * 解析 SHA256SUMS.txt 清单文本。
 */
export function parseSha256SumsManifest(text: string): Map<string, string> {
  if (typeof text !== "string" || !text.trim()) {
    throw new AutoUpdaterError("ERR_INVALID_MANIFEST", "SHA256SUMS.txt 内容为空");
  }
  const map = new Map<string, string>();
  for (const rawLine of text.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const match = /^([0-9a-fA-F]{64})\s{2}(.+)$/.exec(rawLine.trimEnd());
    if (!match) {
      throw new AutoUpdaterError("ERR_INVALID_MANIFEST", `SHA256SUMS.txt 行格式非法: ${rawLine}`);
    }
    const hex = match[1].toLowerCase();
    const fileName = match[2];
    if (!isSafeArtifactFilename(fileName)) {
      throw new AutoUpdaterError("ERR_INVALID_MANIFEST", `SHA256SUMS.txt 文件名非法: ${fileName}`);
    }
    if (map.has(fileName)) {
      throw new AutoUpdaterError("ERR_INVALID_MANIFEST", `SHA256SUMS.txt 重复文件条目: ${fileName}`);
    }
    map.set(fileName, hex);
  }
  return map;
}

/**
 * 从元数据中选择匹配当前 OS 与 CPU 架构的安装包条目。
 */
export function selectUpdateArtifact(
  manifest: UpdateManifest,
  options: { platform?: NodeJS.Platform; arch?: string } = {}
): UpdateArtifactEntry {
  const platform = options.platform ?? process.platform;
  const rawArch = (options.arch ?? process.arch).toLowerCase();
  const arch = rawArch === "aarch64" ? "arm64" : rawArch === "x86_64" ? "x64" : rawArch;

  if (platform === "win32") {
    const exactExe = manifest.files.find(
      (f) => f.url.includes(`-win-${arch}-`) && f.url.endsWith(".exe")
    );
    if (exactExe) return exactExe;
    const exactZip = manifest.files.find(
      (f) => f.url.includes(`-win-${arch}`) && f.url.endsWith(".zip")
    );
    if (exactZip) return exactZip;
  } else if (platform === "darwin") {
    const universalZip = manifest.files.find(
      (f) => f.url.includes("-mac-universal") && f.url.endsWith(".zip")
    );
    if (universalZip) return universalZip;
    const archZip = manifest.files.find(
      (f) => f.url.includes(`-mac-${arch}`) && f.url.endsWith(".zip")
    );
    if (archZip) return archZip;
    const dmg = manifest.files.find((f) => f.url.endsWith(".dmg"));
    if (dmg) return dmg;
  } else {
    const exactAppImage = manifest.files.find(
      (f) => f.url.includes(`-linux-${arch}`) && f.url.endsWith(".AppImage")
    );
    if (exactAppImage) return exactAppImage;
    const anyAppImage = manifest.files.find((f) => f.url.endsWith(".AppImage"));
    if (anyAppImage) return anyAppImage;
  }

  const fallback = manifest.files.find((f) => f.url === manifest.path);
  if (fallback && platform !== "win32") {
    return fallback;
  }
  throw new AutoUpdaterError(
    "ERR_ARTIFACT_NOT_FOUND",
    `未在更新元数据中找到适配 ${platform}/${arch} 的安装器条目`
  );
}
