#!/usr/bin/env node

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { verifySbomFile } from "../../scripts/generate-sbom.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const defaultRepoRoot = path.resolve(desktopRoot, "..");

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SAFE_ARTIFACT_NAME_RE = /^[A-Za-z0-9._-]+$/;
const STABLE_RELEASE_TAG_RE = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const SEMVER_RELEASE_TAG_RE =
  /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

function hasNonEmptyEnv(env, key) {
  return typeof env?.[key] === "string" && env[key].trim().length > 0;
}

function normalizeGatePlatform(rawPlatform = process.platform) {
  const lower = String(rawPlatform ?? "").trim().toLowerCase();
  if (lower === "win32" || lower === "windows" || lower === "win") return "win32";
  if (lower === "darwin" || lower === "macos" || lower === "mac") return "darwin";
  if (lower === "linux" || lower === "ubuntu") return "linux";
  return lower || process.platform;
}

/**
 * 解析并校验 Git 发布 Tag（格式需为 vX.Y.Z 或 vX.Y.Z-prerelease）。
 * @param {unknown} tag
 */
export function parseReleaseTag(tag) {
  if (typeof tag !== "string") {
    return {
      raw: "",
      valid: false,
      isStable: false,
      isPrerelease: false,
      coreVersion: null,
      fullVersion: null,
      prerelease: ""
    };
  }
  const trimmed = tag.trim();
  if (!trimmed) {
    return {
      raw: "",
      valid: false,
      isStable: false,
      isPrerelease: false,
      coreVersion: null,
      fullVersion: null,
      prerelease: ""
    };
  }
  const match = SEMVER_RELEASE_TAG_RE.exec(trimmed);
  if (!match) {
    return {
      raw: trimmed,
      valid: false,
      isStable: false,
      isPrerelease: false,
      coreVersion: null,
      fullVersion: null,
      prerelease: ""
    };
  }
  const prereleaseIds = match[4] ? match[4].split(".") : [];
  for (const id of prereleaseIds) {
    if (/^\d+$/.test(id) && id.length > 1 && id.startsWith("0")) {
      return {
        raw: trimmed,
        valid: false,
        isStable: false,
        isPrerelease: false,
        coreVersion: null,
        fullVersion: null,
        prerelease: ""
      };
    }
  }
  const coreVersion = `${match[1]}.${match[2]}.${match[3]}`;
  const prerelease = match[4] ?? "";
  const buildMeta = match[5] ?? "";
  const isPrerelease = Boolean(prerelease);
  const isStable = !isPrerelease && !buildMeta;
  const fullVersion = isPrerelease ? `${coreVersion}-${prerelease}` : coreVersion;
  return {
    raw: trimmed,
    valid: true,
    isStable,
    isPrerelease,
    coreVersion,
    fullVersion,
    prerelease
  };
}

/**
 * 判定给定 tag 是否为正式稳定发布 tag（严格匹配 vX.Y.Z 且不含 -prerelease 后缀）。
 * 预发布 tag（如 v1.0.0-rc.1、v1.0.0-beta.1）及空值均返回 false。
 * @param {unknown} tag
 * @returns {boolean}
 */
export function isStableReleaseTag(tag) {
  if (typeof tag !== "string") return false;
  return STABLE_RELEASE_TAG_RE.test(tag.trim());
}

/**
 * 评估发布签名与 Apple 公证门禁：
 * - 正式稳定 tag（vX.Y.Z）：强制 fail-closed，Windows 需具备 WIN_CSC_LINK + WIN_CSC_KEY_PASSWORD
 *   （或对应企业签名凭据），macOS 需具备 CSC_LINK + CSC_KEY_PASSWORD 及 Apple 公证凭据；
 * - 预发布 tag（如 v1.0.0-rc.1）或无 tag 演练：允许 unsigned 降级构建并输出 [signing-audit] 告警。
 * @param {{ tag?: string | null; platform?: string; env?: Record<string, string | undefined> }} [options]
 */
export function evaluateSigningGate({
  tag = "",
  platform = process.platform,
  env = process.env
} = {}) {
  const normalizedTag = typeof tag === "string" ? tag.trim() : "";
  const normalizedPlatform = normalizeGatePlatform(platform);
  const requireSigning = isStableReleaseTag(normalizedTag);
  const label = normalizedTag || "workflow_dispatch";
  const errors = [];
  const warnings = [];
  const auditMessages = [];

  let signingEnabled = false;
  let notarizationEnabled = false;

  if (normalizedPlatform === "win32") {
    const hasWinLink = hasNonEmptyEnv(env, "WIN_CSC_LINK");
    const hasWinPassword = hasNonEmptyEnv(env, "WIN_CSC_KEY_PASSWORD");
    const hasWinPfxPair = hasWinLink && hasWinPassword;

    const hasAzureEnterprise =
      hasNonEmptyEnv(env, "AZURE_TENANT_ID") &&
      hasNonEmptyEnv(env, "AZURE_CLIENT_ID") &&
      (hasNonEmptyEnv(env, "AZURE_CLIENT_SECRET") || hasNonEmptyEnv(env, "AZURE_FEDERATED_TOKEN_FILE")) &&
      (hasNonEmptyEnv(env, "AZURE_KEY_VAULT_URI") ||
        hasNonEmptyEnv(env, "AZURE_SIGNING_ENDPOINT") ||
        hasNonEmptyEnv(env, "AZURE_CODE_SIGNING_ENDPOINT") ||
        hasNonEmptyEnv(env, "AZURE_ACCOUNT_NAME"));

    const hasDigiCertEnterprise =
      hasNonEmptyEnv(env, "SM_HOST") &&
      hasNonEmptyEnv(env, "SM_API_KEY") &&
      hasNonEmptyEnv(env, "SM_CLIENT_CERT_FILE") &&
      hasNonEmptyEnv(env, "SM_CLIENT_CERT_PASSWORD");

    signingEnabled = hasWinPfxPair || hasAzureEnterprise || hasDigiCertEnterprise;

    if (requireSigning) {
      if (signingEnabled) {
        auditMessages.push(`[signing-audit] 正式稳定发布 tag (${label})：Windows 代码签名凭据已就绪，强制签名已启用。`);
      } else if (hasWinLink && !hasWinPassword) {
        errors.push(`[signing-audit] 正式稳定发布 tag (${label}) 已配置 WIN_CSC_LINK，但缺少 WIN_CSC_KEY_PASSWORD。`);
      } else if (!hasWinLink && hasWinPassword) {
        errors.push(`[signing-audit] 正式稳定发布 tag (${label}) 已配置 WIN_CSC_KEY_PASSWORD，但缺少 WIN_CSC_LINK。`);
      } else {
        errors.push(
          `[signing-audit] 正式稳定发布 tag (${label}) 强制要求 Windows Authenticode 签名，缺少 WIN_CSC_LINK + WIN_CSC_KEY_PASSWORD（或对应企业签名凭据）。`
        );
      }
    } else if (signingEnabled) {
      auditMessages.push(`[signing-audit] 预发布/演练 (${label})：检测到 Windows 代码签名凭据，将执行已签名打包。`);
    } else if (hasWinLink && !hasWinPassword) {
      warnings.push(
        `[signing-audit] 预发布/演练 (${label}) 检测到 WIN_CSC_LINK 但缺少 WIN_CSC_KEY_PASSWORD；允许 Windows 安装包降级为 unsigned 构建。`
      );
    } else {
      warnings.push(
        `[signing-audit] 预发布/演练 (${label}) 未配置 WIN_CSC_LINK + WIN_CSC_KEY_PASSWORD；允许 Windows 安装包降级为 unsigned 构建。`
      );
    }
  } else if (normalizedPlatform === "darwin") {
    const hasCscLink = hasNonEmptyEnv(env, "CSC_LINK");
    const hasCscPassword = hasNonEmptyEnv(env, "CSC_KEY_PASSWORD");
    signingEnabled = hasCscLink && hasCscPassword;

    const hasAppleApiKey = hasNonEmptyEnv(env, "APPLE_API_KEY");
    const hasAppleIdSet =
      hasNonEmptyEnv(env, "APPLE_ID") &&
      hasNonEmptyEnv(env, "APPLE_APP_SPECIFIC_PASSWORD") &&
      hasNonEmptyEnv(env, "APPLE_TEAM_ID");
    const hasPartialAppleId =
      !hasAppleIdSet &&
      (hasNonEmptyEnv(env, "APPLE_ID") ||
        hasNonEmptyEnv(env, "APPLE_APP_SPECIFIC_PASSWORD") ||
        hasNonEmptyEnv(env, "APPLE_TEAM_ID"));
    const hasNotarizeCreds = hasAppleApiKey || hasAppleIdSet;
    notarizationEnabled = signingEnabled && hasNotarizeCreds;

    if (requireSigning) {
      if (!hasCscLink) {
        errors.push(`[signing-audit] 正式稳定发布 tag (${label}) 强制要求 macOS Developer ID 签名，缺少 CSC_LINK。`);
      }
      if (!hasCscPassword) {
        errors.push(`[signing-audit] 正式稳定发布 tag (${label}) 强制要求 macOS Developer ID 签名，缺少 CSC_KEY_PASSWORD。`);
      }
      if (!hasNotarizeCreds) {
        if (hasPartialAppleId) {
          errors.push(
            `[signing-audit] 正式稳定发布 tag (${label}) Apple ID 公证凭据不完整，必须同时配置 APPLE_ID + APPLE_APP_SPECIFIC_PASSWORD + APPLE_TEAM_ID（或配置 APPLE_API_KEY）。`
          );
        } else {
          errors.push(
            `[signing-audit] 正式稳定发布 tag (${label}) 强制要求 Apple 公证凭据，缺少 APPLE_API_KEY 或（APPLE_ID + APPLE_APP_SPECIFIC_PASSWORD + APPLE_TEAM_ID）。`
          );
        }
      }
      if (errors.length === 0) {
        auditMessages.push(`[signing-audit] 正式稳定发布 tag (${label})：macOS Developer ID 签名与 Apple 公证凭据已就绪。`);
        if (
          hasAppleApiKey &&
          (!hasNonEmptyEnv(env, "APPLE_API_KEY_ID") || !hasNonEmptyEnv(env, "APPLE_API_ISSUER"))
        ) {
          auditMessages.push(
            `[signing-audit] 提示：检测到 APPLE_API_KEY，实际执行 notarytool 公证时需同时配置 APPLE_API_KEY_ID 与 APPLE_API_ISSUER。`
          );
        }
      }
    } else if (!signingEnabled) {
      warnings.push(
        `[signing-audit] 预发布/演练 (${label}) 未配置完整 CSC_LINK + CSC_KEY_PASSWORD；允许 macOS universal 安装包降级为 unsigned 构建（跳过公证）。`
      );
    } else if (!hasNotarizeCreds) {
      warnings.push(
        `[signing-audit] 预发布/演练 (${label}) 已配置 macOS 签名证书但缺少 Apple 公证凭据；允许签名后跳过公证继续构建。`
      );
    } else {
      auditMessages.push(`[signing-audit] 预发布/演练 (${label})：macOS Developer ID 签名与 Apple 公证凭据已就绪。`);
    }
  } else if (normalizedPlatform === "linux") {
    auditMessages.push(
      `[signing-audit] ${requireSigning ? "正式稳定发布 tag" : "预发布/演练"} (${label})：Linux AppImage 通过 SHA-256 / SHA-512 发布清单门禁校验。`
    );
  } else if (requireSigning) {
    errors.push(`[signing-audit] 正式稳定发布 tag (${label}) 不支持未知平台的签名核验: ${platform}`);
  } else {
    warnings.push(`[signing-audit] 预发布/演练 (${label}) 未知平台 (${platform}) 降级为 unsigned 构建。`);
  }

  return {
    ok: errors.length === 0,
    tag: normalizedTag,
    platform: normalizedPlatform,
    requireSigning,
    signingEnabled,
    notarizationEnabled,
    allowUnsigned: !requireSigning,
    errors,
    warnings,
    auditMessages
  };
}

function isSafeArtifactFilename(name) {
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

function cleanYamlScalar(raw) {
  const trimmed = String(raw ?? "").trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function assertValidSha512Base64(value, contextLabel) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${contextLabel}: 缺少 sha512 摘要`);
  }
  const normalized = value.trim();
  const decoded = Buffer.from(normalized, "base64");
  if (decoded.length !== 64 || decoded.toString("base64").replace(/=+$/, "") !== normalized.replace(/=+$/, "")) {
    throw new Error(`${contextLabel}: 非法 sha512 Base64 摘要`);
  }
  return normalized;
}

/**
 * 解析并校验 electron-builder 生成的 latest*.yml 更新元数据文件。
 * @param {string} yamlText
 */
export function parseLatestUpdateYaml(yamlText) {
  if (typeof yamlText !== "string" || !yamlText.trim()) {
    throw new Error("更新元数据 YAML 为空");
  }
  const lines = yamlText.split(/\r?\n/);
  let version = "";
  let mainPath = "";
  let mainSha512 = "";
  let releaseDate = "";
  const files = [];

  let inFiles = false;
  let currentFile = null;
  let skippingBlockScalarIndent = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith("#")) continue;
    if (/^\t/.test(line)) {
      throw new Error(`latest*.yml 第 ${i + 1} 行包含非法 Tab 缩进`);
    }

    const indent = line.search(/\S/);
    if (skippingBlockScalarIndent !== null) {
      if (indent > skippingBlockScalarIndent) continue;
      skippingBlockScalarIndent = null;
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
        skippingBlockScalarIndent = 0;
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
        const afterDash = trimmed.slice(2).trim();
        const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(afterDash);
        if (kv) {
          const [, k, r] = kv;
          currentFile[k] = k === "size" || k === "blockMapSize" ? Number(cleanYamlScalar(r)) : cleanYamlScalar(r);
        }
        continue;
      }
      if (currentFile) {
        const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(trimmed);
        if (kv) {
          const [, k, r] = kv;
          currentFile[k] = k === "size" || k === "blockMapSize" ? Number(cleanYamlScalar(r)) : cleanYamlScalar(r);
        }
      }
    }
  }
  if (currentFile) files.push(currentFile);

  if (!version) {
    throw new Error("latest*.yml 缺少 version 字段");
  }
  if (files.length === 0) {
    throw new Error("latest*.yml 缺少 files 列表");
  }

  const normalizedFiles = files.map((item, idx) => {
    const label = `latest*.yml files[${idx}]`;
    if (!isSafeArtifactFilename(item.url)) {
      throw new Error(`${label} 包含非法产物文件名: ${String(item.url ?? "")}`);
    }
    const sha512 = assertValidSha512Base64(item.sha512, `${label} (${item.url})`);
    const size = item.size !== undefined ? Number(item.size) : undefined;
    if (size !== undefined && (!Number.isSafeInteger(size) || size <= 0)) {
      throw new Error(`${label} (${item.url}) size 非法: ${String(item.size)}`);
    }
    const blockMapSize = item.blockMapSize !== undefined ? Number(item.blockMapSize) : undefined;
    if (blockMapSize !== undefined && (!Number.isSafeInteger(blockMapSize) || blockMapSize <= 0)) {
      throw new Error(`${label} (${item.url}) blockMapSize 非法: ${String(item.blockMapSize)}`);
    }
    return {
      url: item.url,
      sha512,
      ...(size !== undefined ? { size } : {}),
      ...(blockMapSize !== undefined ? { blockMapSize } : {})
    };
  });

  if (mainPath && !isSafeArtifactFilename(mainPath)) {
    throw new Error(`latest*.yml path 字段包含非法文件名: ${mainPath}`);
  }
  if (mainSha512) {
    assertValidSha512Base64(mainSha512, "latest*.yml path/sha512");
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
 * 解析并校验 SHA256SUMS.txt 清单文本。
 * @param {string} text
 * @returns {Map<string, string>}
 */
export function parseSha256SumsText(text) {
  if (typeof text !== "string" || !text.trim()) {
    throw new Error("SHA256SUMS.txt 为空");
  }
  const map = new Map();
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    if (!rawLine.trim()) continue;
    const match = /^([0-9a-fA-F]{64})\s{2}(.+)$/.exec(rawLine.trimEnd());
    if (!match) {
      throw new Error(`SHA256SUMS.txt 第 ${i + 1} 行格式非法（必须为 "<64-hex>  <filename>"）`);
    }
    const digest = match[1].toLowerCase();
    const fileName = match[2];
    if (!SHA256_HEX_RE.test(digest)) {
      throw new Error(`SHA256SUMS.txt 第 ${i + 1} 行摘要格式非法`);
    }
    if (!isSafeArtifactFilename(fileName)) {
      throw new Error(`SHA256SUMS.txt 第 ${i + 1} 行文件名非法或存在路径穿越: ${fileName}`);
    }
    if (map.has(fileName)) {
      throw new Error(`SHA256SUMS.txt 存在重复条目: ${fileName}`);
    }
    map.set(fileName, digest);
  }
  if (map.size === 0) {
    throw new Error("SHA256SUMS.txt 未包含任何校验条目");
  }
  return map;
}

/**
 * 核对目录内全部发布产物与 SHA256SUMS.txt 摘要一致，且无未登记的遗漏产物。
 * @param {string} dir
 * @param {string} [sumsTextOverride]
 */
export function verifySha256SumsDirectory(dir, sumsTextOverride) {
  const sumsPath = path.join(dir, "SHA256SUMS.txt");
  const rawSums = sumsTextOverride ?? (fs.existsSync(sumsPath) ? fs.readFileSync(sumsPath, "utf8") : "");
  if (!rawSums) {
    throw new Error(`缺少 SHA256SUMS.txt: ${sumsPath}`);
  }
  const expectedMap = parseSha256SumsText(rawSums);

  const actualFiles = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name !== "SHA256SUMS.txt")
    .map((entry) => entry.name)
    .sort();

  const missingFromDir = [];
  const mismatched = [];
  for (const [fileName, expectedHex] of expectedMap.entries()) {
    const targetPath = path.join(dir, fileName);
    if (!fs.existsSync(targetPath)) {
      missingFromDir.push(fileName);
      continue;
    }
    const actualHex = crypto.createHash("sha256").update(fs.readFileSync(targetPath)).digest("hex");
    if (!crypto.timingSafeEqual(Buffer.from(actualHex, "hex"), Buffer.from(expectedHex, "hex"))) {
      mismatched.push(`${fileName} (expected=${expectedHex}, actual=${actualHex})`);
    }
  }

  const unlistedFiles = actualFiles.filter((name) => !expectedMap.has(name));
  if (missingFromDir.length > 0 || mismatched.length > 0 || unlistedFiles.length > 0) {
    const reasons = [];
    if (missingFromDir.length > 0) reasons.push(`缺失产物: ${missingFromDir.join(", ")}`);
    if (mismatched.length > 0) reasons.push(`SHA-256 不匹配: ${mismatched.join("; ")}`);
    if (unlistedFiles.length > 0) reasons.push(`未纳入 SHA256SUMS.txt 的产物: ${unlistedFiles.join(", ")}`);
    throw new Error(`SHA256SUMS 校验失败: ${reasons.join(" | ")}`);
  }

  return {
    verifiedCount: expectedMap.size,
    files: [...expectedMap.keys()].sort()
  };
}

/**
 * 校验指定 latest*.yml 中的版本与文件 SHA-512 / size 是否与本地目录真实一致。
 */
export function verifyLatestMetadataMatchesFiles(dir, yamlFilename, expectedVersion) {
  const yamlPath = path.join(dir, yamlFilename);
  if (!fs.existsSync(yamlPath)) {
    throw new Error(`缺少更新元数据文件: ${yamlPath}`);
  }
  const parsed = parseLatestUpdateYaml(fs.readFileSync(yamlPath, "utf8"));
  if (expectedVersion && parsed.version !== expectedVersion) {
    throw new Error(`${yamlFilename} 版本不匹配: expected=${expectedVersion}, got=${parsed.version}`);
  }

  for (const entry of parsed.files) {
    const targetPath = path.join(dir, entry.url);
    if (!fs.existsSync(targetPath)) {
      throw new Error(`${yamlFilename} 引用的安装器产物不存在: ${entry.url}`);
    }
    const bytes = fs.readFileSync(targetPath);
    if (entry.size !== undefined && bytes.byteLength !== entry.size) {
      throw new Error(
        `${yamlFilename} 产物 ${entry.url} 字节大小不匹配: expected=${entry.size}, actual=${bytes.byteLength}`
      );
    }
    const actualSha512 = crypto.createHash("sha512").update(bytes).digest("base64");
    const expectedBuf = Buffer.from(entry.sha512, "base64");
    const actualBuf = Buffer.from(actualSha512, "base64");
    if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
      throw new Error(`${yamlFilename} 产物 ${entry.url} SHA-512 摘要校验失败`);
    }
  }
  return parsed;
}

function normalizeTargets(targetConfig) {
  if (!targetConfig) return [];
  const items = Array.isArray(targetConfig) ? targetConfig : [targetConfig];
  return items.map((item) => {
    if (typeof item === "string") return { target: item, arch: [] };
    const arches = Array.isArray(item.arch) ? item.arch : item.arch ? [item.arch] : [];
    return { target: item.target, arch: arches };
  });
}

const PNG_SIGNATURE_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function assertBinaryIconFile(absPath, kind, errors) {
  if (!fs.existsSync(absPath)) {
    errors.push(`缺少桌面品牌图标文件: ${absPath}`);
    return;
  }
  const buf = fs.readFileSync(absPath);
  if (kind === "ico") {
    if (buf.length < 22 || buf.readUInt16LE(0) !== 0 || buf.readUInt16LE(2) !== 1 || buf.readUInt16LE(4) < 4) {
      errors.push(`Windows ICO 图标格式非法或帧数不足: ${absPath}`);
    }
  } else if (kind === "icns") {
    if (buf.length < 16 || buf.subarray(0, 4).toString("ascii") !== "icns") {
      errors.push(`macOS ICNS 图标魔数非法: ${absPath}`);
    }
  } else if (kind === "png") {
    if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIGNATURE_BYTES)) {
      errors.push(`Linux PNG 图标魔数非法: ${absPath}`);
    }
  }
}

/**
 * 静态门禁校验 desktop/package.json 的 1.0 三端多架构、签名、品牌图标与 GitHub publish 配置。
 */
export function verifyDesktopBuildConfig(
  desktopPkg,
  expectedRepo = { owner: "6Riemann9", repo: "equaxis-agent" },
  desktopRoot = null
) {
  const errors = [];
  const build = desktopPkg?.build;
  if (!build || typeof build !== "object") {
    throw new Error("desktop/package.json 缺少 build 配置节点");
  }
  if (!build.appId || !build.productName) {
    errors.push("build.appId 与 build.productName 不能为空");
  }
  const executableName = typeof build.executableName === "string" ? build.executableName.trim() : "";
  if (!executableName || !/^[A-Za-z0-9._ -]+$/.test(executableName)) {
    errors.push("build.executableName 必须显式配置且仅包含安全文件名字符（禁止 @ 与 /）");
  }

  // 1. Windows: x64 + arm64 (nsis + zip) & verifyUpdateCodeSignature: true
  const winTargets = normalizeTargets(build.win?.target);
  for (const targetName of ["nsis", "zip"]) {
    const found = winTargets.find((t) => t.target === targetName);
    if (!found) {
      errors.push(`build.win.target 缺少 "${targetName}"`);
    } else {
      for (const arch of ["x64", "arm64"]) {
        if (!found.arch.includes(arch)) {
          errors.push(`build.win.target(${targetName}).arch 缺少 "${arch}"`);
        }
      }
    }
  }
  if (build.win?.verifyUpdateCodeSignature !== true) {
    errors.push("build.win.verifyUpdateCodeSignature 必须显式为 true");
  }

  // 2. macOS: universal (dmg + zip), hardenedRuntime: true, gatekeeperAssess: false, 不硬编码 identity: null
  const macTargets = normalizeTargets(build.mac?.target);
  for (const targetName of ["dmg", "zip"]) {
    const found = macTargets.find((t) => t.target === targetName);
    if (!found) {
      errors.push(`build.mac.target 缺少 "${targetName}"`);
    } else if (!found.arch.includes("universal")) {
      errors.push(`build.mac.target(${targetName}).arch 必须包含 "universal"`);
    }
  }
  if (build.mac?.hardenedRuntime !== true) {
    errors.push("build.mac.hardenedRuntime 必须为 true");
  }
  if (build.mac?.gatekeeperAssess !== false) {
    errors.push("build.mac.gatekeeperAssess 必须为 false");
  }
  if (build.mac?.identity === null) {
    errors.push("build.mac.identity 严禁写死为 null（否则会阻止 CSC_LINK 条件签名）");
  }
  const x64ArchFiles = typeof build.mac?.x64ArchFiles === "string" ? build.mac.x64ArchFiles.trim() : "";
  if (!x64ArchFiles || !x64ArchFiles.includes("runtime/node_modules") || !x64ArchFiles.includes(".node")) {
    errors.push(
      'build.mac.x64ArchFiles 必须配置并覆盖 runtime/node_modules 下的 .node 文件（放行 @earendil-works/pi-tui 预置单架构插件）'
    );
  }

  // 3. Linux: AppImage / deb / rpm 多格式且覆盖 x64 与 arm64，使用 ${arch} 区分架构后缀
  const linuxTargets = normalizeTargets(build.linux?.target);
  for (const targetType of ["AppImage", "deb", "rpm"]) {
    const match = linuxTargets.find((t) => t.target === targetType);
    if (!match || !match.arch.includes("x64") || !match.arch.includes("arm64")) {
      errors.push(`build.linux.target 必须配置同时包含 x64 与 arm64 的 ${targetType}`);
    }
  }
  const linuxArtifactName = typeof build.linux?.artifactName === "string" ? build.linux.artifactName : "";
  if (!linuxArtifactName.includes("-linux-${arch}.${ext}")) {
    errors.push('build.linux.artifactName 必须包含 "-linux-${arch}.${ext}"');
  }

  const fpmTargets = ["deb", "rpm"].filter((t) => linuxTargets.some((entry) => entry.target === t));
  if (fpmTargets.length > 0) {
    const authorField = desktopPkg?.author;
    const hasAuthorEmail =
      (typeof authorField === "string" && /<[^<>\s@]+@[^<>\s@]+\.[^<>\s@]+>/.test(authorField)) ||
      (authorField &&
        typeof authorField === "object" &&
        typeof authorField.email === "string" &&
        /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(authorField.email.trim()));
    const hasLinuxMaintainer =
      typeof build.linux?.maintainer === "string" && build.linux.maintainer.trim().length > 0;
    const allFpmTargetsHaveMaintainer = fpmTargets.every(
      (t) => typeof build[t]?.maintainer === "string" && build[t].maintainer.trim().length > 0
    );
    if (!hasAuthorEmail && !hasLinuxMaintainer && !allFpmTargetsHaveMaintainer) {
      errors.push("build.linux 构建 deb/rpm 时必须配置含邮箱的 author 或 linux.maintainer");
    }

    if (typeof desktopPkg?.name === "string" && desktopPkg.name.startsWith("@")) {
      for (const fpmTarget of fpmTargets) {
        const pkgName = typeof build[fpmTarget]?.packageName === "string" ? build[fpmTarget].packageName.trim() : "";
        if (!/^[a-z0-9][a-z0-9+.-]+$/.test(pkgName)) {
          errors.push(
            `scoped 包名 (${desktopPkg.name}) 构建 Linux 安装包时必须配置合法的 build.${fpmTarget}.packageName`
          );
        }
      }
    }
  }

  // 3.5 Windows / Linux 单架构脚本隔离检查
  for (const scriptKey of ["dist:win:x64", "dist:win:arm64", "dist:linux:x64", "dist:linux:arm64"]) {
    const scriptCmd = desktopPkg?.scripts?.[scriptKey];
    if (typeof scriptCmd !== "string" || !scriptCmd.includes("package-arch.mjs")) {
      errors.push(`desktopPkg.scripts["${scriptKey}"] 必须通过 package-arch.mjs 进行单架构裁剪打包`);
    }
  }

  // 3.6 三端桌面应用图标配置与资产二进制校验
  const winIcon = typeof build.win?.icon === "string" ? build.win.icon.trim() : "";
  const macIcon = typeof build.mac?.icon === "string" ? build.mac.icon.trim() : "";
  const linuxIcon = typeof build.linux?.icon === "string" ? build.linux.icon.trim() : "";
  if (!winIcon || !winIcon.toLowerCase().endsWith(".ico")) {
    errors.push("build.win.icon 必须显式配置为 .ico 图标路径（例如 build/icon.ico）");
  }
  if (!macIcon || !macIcon.toLowerCase().endsWith(".icns")) {
    errors.push("build.mac.icon 必须显式配置为 .icns 图标路径（例如 build/icon.icns）");
  }
  if (!linuxIcon || !linuxIcon.toLowerCase().endsWith(".png")) {
    errors.push("build.linux.icon 必须显式配置为 .png 图标路径（例如 build/icon.png）");
  }
  if (desktopRoot) {
    if (winIcon) assertBinaryIconFile(path.resolve(desktopRoot, winIcon), "ico", errors);
    if (macIcon) assertBinaryIconFile(path.resolve(desktopRoot, macIcon), "icns", errors);
    if (linuxIcon) assertBinaryIconFile(path.resolve(desktopRoot, linuxIcon), "png", errors);
  }

  // 4. GitHub Releases publish 通道
  const publishers = Array.isArray(build.publish)
    ? build.publish
    : build.publish
      ? [build.publish]
      : [];
  const ghPub = publishers.find((p) => p && typeof p === "object" && p.provider === "github");
  if (!ghPub) {
    errors.push('build.publish 必须配置 provider: "github"');
  } else {
    if (ghPub.owner !== expectedRepo.owner || ghPub.repo !== expectedRepo.repo) {
      errors.push(
        `build.publish GitHub 仓库配置错误（expected=${expectedRepo.owner}/${expectedRepo.repo}, got=${ghPub.owner}/${ghPub.repo}）`
      );
    }
    if (ghPub.protocol && ghPub.protocol !== "https") {
      errors.push("build.publish.protocol 不允许降级为非 https");
    }
  }

  if (errors.length > 0) {
    throw new Error(`desktop/package.json 打包签名配置校验失败:\n- ${errors.join("\n- ")}`);
  }

  return {
    appId: build.appId,
    winArches: ["x64", "arm64"],
    macArch: "universal",
    linuxTarget: "AppImage",
    linuxTargets: ["AppImage", "deb", "rpm"],
    linuxArches: ["x64", "arm64"],
    publish: { owner: ghPub.owner, repo: ghPub.repo }
  };
}

function hasTopLevelEscalatedPermissions(workflowYamlText) {
  const lines = workflowYamlText.split(/\r?\n/);
  let inTopPermissions = false;
  for (const line of lines) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const indent = line.search(/\S/);
    if (indent === 0) {
      if (inTopPermissions) break;
      if (/^permissions:\s*$/.test(line.trim())) {
        inTopPermissions = true;
      } else if (/^permissions:\s*(.+)$/.test(line.trim())) {
        const val = line.trim().slice("permissions:".length).trim();
        if (val !== "read-all") return true;
      }
      continue;
    }
    if (inTopPermissions && indent === 2) {
      if (!/^[A-Za-z0-9_-]+:\s*read\s*$/.test(line.trim())) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 静态门禁校验 .github/workflows/release.yml 多架构编译、条件签名、SBOM 与来源证明门禁。
 */
export function verifyReleaseWorkflowConfig(workflowYamlText) {
  const errors = [];
  if (typeof workflowYamlText !== "string" || !workflowYamlText.trim()) {
    throw new Error("release.yml 内容为空");
  }

  if (/^\s+CSC_IDENTITY_AUTO_DISCOVERY:\s*["']?false["']?\s*$/m.test(workflowYamlText)) {
    errors.push('release.yml 禁止在 env 中无条件写死 CSC_IDENTITY_AUTO_DISCOVERY: "false"');
  }

  if (hasTopLevelEscalatedPermissions(workflowYamlText)) {
    errors.push("release.yml 顶层 permissions 必须保持最小只读权限（contents: read）");
  }

  const requiredSnippets = [
    ["aarch64-pc-windows-msvc", "缺少 Windows ARM64 Rust 编译目标"],
    ["windows-11-arm", "缺少 Windows ARM64 原生测试运行器 windows-11-arm"],
    ["ubuntu-24.04-arm", "缺少 Linux ARM64 原生构建运行器 ubuntu-24.04-arm"],
    ["aarch64-unknown-linux-gnu", "缺少 Linux ARM64 Rust 编译目标 aarch64-unknown-linux-gnu"],
    ["equaxis-native-linux-arm64", "缺少 equaxis-native-linux-arm64 产物"],
    ["equaxis-native-windows-arm64.exe", "缺少 equaxis-native-windows-arm64.exe 产物"],
    ["equaxis-native-windows-x64.exe", "缺少 equaxis-native-windows-x64.exe 产物"],
    ["aarch64-apple-darwin", "缺少 macOS arm64 编译目标"],
    ["x86_64-apple-darwin", "缺少 macOS x64 编译目标"],
    ["lipo -create", "缺少 macOS universal 二进制 lipo -create 合成命令"],
    ["equaxis-native-macos-universal", "缺少 equaxis-native-macos-universal 产物"],
    ["equaxis-native-linux-x64", "缺少 equaxis-native-linux-x64 产物"],
    ["*.deb", "缺少 Linux .deb 安装包收集"],
    ["*.rpm", "缺少 Linux .rpm 安装包收集"],
    ["publish-docker-hub", "缺少 publish-docker-hub Hub 容器发布 Job"],
    ["ghcr.io/6riemann9/equaxis-hub", "缺少 GHCR Hub 镜像目标 ghcr.io/6riemann9/equaxis-hub"],
    ["WIN_CSC_LINK", "缺少 WIN_CSC_LINK 条件签名变量"],
    ["WIN_CSC_KEY_PASSWORD", "缺少 WIN_CSC_KEY_PASSWORD 证书密码环境变量"],
    ["CSC_LINK", "缺少 CSC_LINK 条件签名变量"],
    ["CSC_KEY_PASSWORD", "缺少 CSC_KEY_PASSWORD 证书密码环境变量"],
    ["APPLE_ID", "缺少 APPLE_ID 公证凭据变量"],
    ["APPLE_API_KEY", "缺少 APPLE_API_KEY 公证凭据变量"],
    ["--mode signing-gate", "缺少 --mode signing-gate 正式 tag 签名硬门禁分流检查"],
    ["Get-AuthenticodeSignature", "缺少 Windows 安装包产物级 Get-AuthenticodeSignature 验证"],
    ["codesign --verify", "缺少 macOS 产物级 codesign --verify 验证"],
    ["xcrun stapler validate", "缺少 macOS 公证凭证 xcrun stapler validate 验证"],
    ["--require-signed", "缺少稳定发布态 --require-signed 门禁参数"],
    ["--prerelease", "缺少预发布 --prerelease 标记处理"],
    ["latest*.yml", "缺少 latest*.yml 更新元数据收集"],
    ["*.blockmap", "缺少 *.blockmap 增量差分文件收集"],
    ["SHA256SUMS.txt", "缺少 SHA256SUMS.txt 生成步骤"],
    ["verify-release-signing.mjs", "缺少 verify-release-signing.mjs 门禁执行"],
    ["generate-sbom.mjs", "缺少 CycloneDX SBOM 生成与校验脚本 generate-sbom.mjs 调用"],
    [".cdx.json", "缺少 CycloneDX .cdx.json SBOM 产物收集与发布"],
    [/actions\/attest-build-provenance@(?:v2|[0-9a-f]{40})\b/, "缺少 actions/attest-build-provenance@v2 构建来源证明步骤"],
    ["--provenance", "缺少 npm publish --provenance 来源证明参数"],
    ["id-token: write", "缺少 job 级 OIDC id-token: write 权限"],
    ["attestations: write", "缺少 job 级 attestations: write 权限"]
  ];

  if (/gh\s+release\s+upload[^\n]*--clobber/.test(workflowYamlText)) {
    errors.push("release.yml 禁止在 gh release upload 中使用 --clobber 覆盖已发布资产");
  }

  for (const [needle, msg] of requiredSnippets) {
    const matched = needle instanceof RegExp ? needle.test(workflowYamlText) : workflowYamlText.includes(needle);
    if (!matched) {
      errors.push(msg);
    }
  }

  if (errors.length > 0) {
    throw new Error(`release.yml 发布签名门禁校验失败:\n- ${errors.join("\n- ")}`);
  }

  return { ok: true };
}

function validateCycloneDxArtifactBasic(filePath, expectedVersion) {
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (err) {
    throw new Error(
      `SBOM JSON 解析失败 (${path.basename(filePath)}): ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (doc?.bomFormat !== "CycloneDX" || doc?.specVersion !== "1.5") {
    throw new Error(
      `SBOM 格式非法 (${path.basename(filePath)}): 期望 CycloneDX 1.5`
    );
  }
  const compVer = doc?.metadata?.component?.version;
  if (expectedVersion && compVer !== expectedVersion) {
    throw new Error(
      `SBOM 版本不匹配 (${path.basename(filePath)}): expected=${expectedVersion}, got=${String(compVer)}`
    );
  }
  if (!Array.isArray(doc?.components) || doc.components.length === 0) {
    throw new Error(`SBOM components 为空 (${path.basename(filePath)})`);
  }
  if (!Array.isArray(doc?.dependencies) || doc.dependencies.length === 0) {
    throw new Error(`SBOM dependencies 为空 (${path.basename(filePath)})`);
  }
}

/**
 * 发布态门禁：校验 staged release 目录具备全量三端多架构安装包、native 二进制、
 * latest*.yml 更新元数据、blockmap、CycloneDX SBOM（启用 requireSbom 时）与全量 SHA256SUMS.txt 一致性。
 */
export function verifyReleaseArtifactsDirectory({
  dir,
  version,
  requireSigned = false,
  requireSbom = false,
  skipMacos = false,
  repoRoot = null,
  tag = null,
  platform = process.platform,
  env = process.env
}) {
  if (!dir || !fs.existsSync(dir)) {
    throw new Error(`发布产物目录不存在: ${dir}`);
  }
  if (!version) {
    throw new Error("发布态校验必须指定 version");
  }
  if (skipMacos && tag && isStableReleaseTag(tag)) {
    throw new Error(`正式稳定发布 Tag (${tag}) 严禁启用 --skip-macos`);
  }
  if (skipMacos && requireSigned) {
    throw new Error("--require-signed 发布门禁严禁同时启用 --skip-macos");
  }

  const expectedSbomFiles = [
    `equaxis-agent-${version}.cdx.json`,
    `equaxis-desktop-${version}.cdx.json`
  ];

  const macosRequiredFiles = skipMacos
    ? []
    : [
        `Equaxis-Desktop-${version}-mac-universal.dmg`,
        `Equaxis-Desktop-${version}-mac-universal.zip`,
        `Equaxis-Desktop-${version}-mac-universal.zip.blockmap`,
        "equaxis-native-macos-universal",
        "latest-mac.yml"
      ];

  const linuxArtifactGroups = [
    [`Equaxis-Desktop-${version}-linux-x86_64.AppImage`, `Equaxis-Desktop-${version}-linux-x64.AppImage`],
    [`Equaxis-Desktop-${version}-linux-amd64.deb`, `Equaxis-Desktop-${version}-linux-x64.deb`],
    [`Equaxis-Desktop-${version}-linux-x86_64.rpm`, `Equaxis-Desktop-${version}-linux-x64.rpm`],
    [`Equaxis-Desktop-${version}-linux-arm64.AppImage`],
    [`Equaxis-Desktop-${version}-linux-arm64.deb`],
    [`Equaxis-Desktop-${version}-linux-aarch64.rpm`, `Equaxis-Desktop-${version}-linux-arm64.rpm`]
  ];

  const requiredFiles = [
    `Equaxis-Desktop-${version}-win-x64-setup.exe`,
    `Equaxis-Desktop-${version}-win-x64-setup.exe.blockmap`,
    `Equaxis-Desktop-${version}-win-x64.zip`,
    `Equaxis-Desktop-${version}-win-arm64-setup.exe`,
    `Equaxis-Desktop-${version}-win-arm64-setup.exe.blockmap`,
    `Equaxis-Desktop-${version}-win-arm64.zip`,
    ...macosRequiredFiles.slice(0, 3),
    "equaxis-native-linux-x64",
    "equaxis-native-linux-arm64",
    "equaxis-native-windows-x64.exe",
    "equaxis-native-windows-arm64.exe",
    ...(skipMacos ? [] : ["equaxis-native-macos-universal"]),
    `equaxis-agent-${version}.tgz`,
    ...(requireSbom ? expectedSbomFiles : []),
    "latest.yml",
    ...(skipMacos ? [] : ["latest-mac.yml"]),
    "latest-linux.yml",
    "latest-linux-arm64.yml",
    "SHA256SUMS.txt"
  ];

  const missing = requiredFiles.filter((name) => !fs.existsSync(path.join(dir, name)));
  for (const candidates of linuxArtifactGroups) {
    if (!candidates.some((name) => fs.existsSync(path.join(dir, name)))) {
      missing.push(candidates.join(" 或 "));
    }
  }
  if (missing.length > 0) {
    throw new Error(`发布产物完整性门禁失败，缺少必需文件:\n- ${missing.join("\n- ")}`);
  }

  const sha256Report = verifySha256SumsDirectory(dir);
  const shaVerifiedSet = new Set(sha256Report.files);
  const presentSbomFiles = sha256Report.files.filter((name) => name.endsWith(".cdx.json"));
  if (requireSbom) {
    for (const sbomName of expectedSbomFiles) {
      if (!shaVerifiedSet.has(sbomName)) {
        throw new Error(`SBOM 文件未纳入 SHA256SUMS.txt 校验: ${sbomName}`);
      }
      const sbomPath = path.join(dir, sbomName);
      validateCycloneDxArtifactBasic(sbomPath, version);
      if (repoRoot) {
        verifySbomFile({ filePath: sbomPath, repoRoot });
      }
    }
  } else {
    for (const sbomName of presentSbomFiles) {
      validateCycloneDxArtifactBasic(path.join(dir, sbomName), version);
    }
  }

  const winMeta = verifyLatestMetadataMatchesFiles(dir, "latest.yml", version);
  const macMeta = skipMacos ? null : verifyLatestMetadataMatchesFiles(dir, "latest-mac.yml", version);
  const linuxMeta = verifyLatestMetadataMatchesFiles(dir, "latest-linux.yml", version);
  const linuxArm64Meta = verifyLatestMetadataMatchesFiles(dir, "latest-linux-arm64.yml", version);

  const winUrls = new Set(winMeta.files.map((f) => f.url));
  for (const expectedWinInstaller of [
    `Equaxis-Desktop-${version}-win-x64-setup.exe`,
    `Equaxis-Desktop-${version}-win-arm64-setup.exe`
  ]) {
    if (!winUrls.has(expectedWinInstaller)) {
      throw new Error(`latest.yml 必须同时覆盖 x64 与 arm64 安装器（缺少 ${expectedWinInstaller}）`);
    }
  }

  const macUrls = macMeta ? new Set(macMeta.files.map((f) => f.url)) : new Set();
  if (!skipMacos && !macUrls.has(`Equaxis-Desktop-${version}-mac-universal.zip`)) {
    throw new Error(`latest-mac.yml 必须包含 Equaxis-Desktop-${version}-mac-universal.zip`);
  }

  const linuxUrls = new Set(linuxMeta.files.map((f) => f.url));
  if (
    !linuxUrls.has(`Equaxis-Desktop-${version}-linux-x86_64.AppImage`) &&
    !linuxUrls.has(`Equaxis-Desktop-${version}-linux-x64.AppImage`)
  ) {
    throw new Error(`latest-linux.yml 必须包含 Equaxis-Desktop-${version}-linux-x86_64.AppImage`);
  }

  const linuxArm64Urls = new Set(linuxArm64Meta.files.map((f) => f.url));
  if (!linuxArm64Urls.has(`Equaxis-Desktop-${version}-linux-arm64.AppImage`)) {
    throw new Error(`latest-linux-arm64.yml 必须包含 Equaxis-Desktop-${version}-linux-arm64.AppImage`);
  }

  if (requireSigned) {
    const effectiveTag = tag || `v${version}`;
    const gate = evaluateSigningGate({ tag: effectiveTag, platform, env });
    if (!gate.ok) {
      throw new Error(`--require-signed 已启用，签名门禁校验失败: ${gate.errors.join(" | ")}`);
    }
  }

  return {
    version,
    skipMacos,
    sha256VerifiedCount: sha256Report.verifiedCount,
    sbomFiles: presentSbomFiles,
    winFiles: [...winUrls],
    macFiles: [...macUrls],
    linuxFiles: [...linuxUrls],
    linuxArm64Files: [...linuxArm64Urls]
  };
}

function isValidIsoDateString(dateStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const parsed = new Date(`${dateStr}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === dateStr;
}

/**
 * 解析并校验 CHANGELOG.md 与目标发布 Tag / 清单版本的一致性，防止预发布静默回退旧核心版本。
 * @param {{ changelogText: string; tag?: string | null; manifestVersion?: string | null }} options
 */
export function verifyChangelogForTag({ changelogText, tag = null, manifestVersion = null } = {}) {
  if (typeof changelogText !== "string" || !changelogText.trim()) {
    throw new Error("CHANGELOG.md 内容为空");
  }

  const lines = changelogText.split(/\r?\n/);
  const sections = [];
  let current = null;
  for (const line of lines) {
    const headingMatch = /^## \[([^\]]+)\](.*)$/.exec(line);
    if (headingMatch) {
      if (current) {
        current.body = current.bodyLines.join("\n").trim();
        sections.push(current);
      }
      const ver = headingMatch[1].trim();
      const tail = headingMatch[2] ?? "";
      const dateMatch = /^\s+-\s+(\d{4}-\d{2}-\d{2})(?:\s|$)/.exec(tail);
      const date = dateMatch && isValidIsoDateString(dateMatch[1]) ? dateMatch[1] : null;
      current = { version: ver, date, hasDate: Boolean(date), bodyLines: [], body: "" };
      continue;
    }
    if (current) {
      current.bodyLines.push(line);
    }
  }
  if (current) {
    current.body = current.bodyLines.join("\n").trim();
    sections.push(current);
  }

  const normalizedTag = typeof tag === "string" ? tag.trim() : "";
  const normalizedManifest = typeof manifestVersion === "string" ? manifestVersion.trim() : "";

  if (normalizedTag) {
    const parsed = parseReleaseTag(normalizedTag);
    if (!parsed.valid) {
      throw new Error(`发布 Tag 格式非法: "${normalizedTag}"`);
    }

    if (parsed.isStable) {
      if (normalizedManifest && parsed.fullVersion !== normalizedManifest) {
        throw new Error(`稳定发布 Tag (${normalizedTag}) 与清单版本 (${normalizedManifest}) 不一致`);
      }
      const exact = sections.find((s) => s.version === parsed.fullVersion);
      if (!exact) {
        throw new Error(`CHANGELOG.md 缺少稳定发布版本 [${parsed.fullVersion}] 章节`);
      }
      if (!exact.hasDate) {
        throw new Error(`CHANGELOG.md 版本 [${parsed.fullVersion}] 必须包含合法日期 (## [${parsed.fullVersion}] - YYYY-MM-DD)`);
      }
      if (!exact.body) {
        throw new Error(`CHANGELOG.md 版本 [${parsed.fullVersion}] 发布说明正文为空`);
      }
      return {
        matchedVersion: exact.version,
        date: exact.date,
        isFallbackToCore: false,
        notesHeading: `${exact.version} - ${exact.date}`,
        notesBody: exact.body
      };
    }

    const exactPre = sections.find((s) => s.version === parsed.fullVersion);
    if (exactPre) {
      if (!exactPre.body) {
        throw new Error(`CHANGELOG.md 预发布版本 [${parsed.fullVersion}] 正文为空`);
      }
      return {
        matchedVersion: exactPre.version,
        date: exactPre.date,
        isFallbackToCore: false,
        notesHeading: exactPre.date ? `${exactPre.version} - ${exactPre.date}` : exactPre.version,
        notesBody: exactPre.body
      };
    }

    if (normalizedManifest && parsed.coreVersion !== normalizedManifest) {
      throw new Error(
        `预发布 Tag (${normalizedTag}) 核心版本 ${parsed.coreVersion} 与当前清单版本 ${normalizedManifest} 不一致，拒绝回退旧版 CHANGELOG`
      );
    }
    const coreEntry = sections.find((s) => s.version === parsed.coreVersion);
    if (!coreEntry) {
      throw new Error(
        `CHANGELOG.md 既无 [${parsed.fullVersion}] 也无当前周期核心版本 [${parsed.coreVersion}]，禁止误用旧版变更说明`
      );
    }
    if (!coreEntry.body) {
      throw new Error(`CHANGELOG.md 核心版本 [${parsed.coreVersion}] 正文为空`);
    }
    return {
      matchedVersion: coreEntry.version,
      date: coreEntry.date,
      isFallbackToCore: true,
      notesHeading: `${parsed.fullVersion} (${parsed.coreVersion})`,
      notesBody: coreEntry.body
    };
  }

  if (!normalizedManifest) {
    throw new Error("校验 CHANGELOG.md 时必须提供 tag 或 manifestVersion");
  }
  const entry = sections.find((s) => s.version === normalizedManifest);
  if (!entry) {
    throw new Error(`CHANGELOG.md 缺少当前版本 [${normalizedManifest}] 章节`);
  }
  if (!entry.hasDate) {
    throw new Error(`CHANGELOG.md 版本 [${normalizedManifest}] 必须包含合法日期 (## [${normalizedManifest}] - YYYY-MM-DD)`);
  }
  if (!entry.body) {
    throw new Error(`CHANGELOG.md 版本 [${normalizedManifest}] 正文为空`);
  }
  return {
    matchedVersion: entry.version,
    date: entry.date,
    isFallbackToCore: false,
    notesHeading: `${entry.version} - ${entry.date}`,
    notesBody: entry.body
  };
}

function assertTagMatchesManifestVersion(rawTag, manifestVersion) {
  const parsed = parseReleaseTag(rawTag);
  if (!parsed.valid) {
    throw new Error(`发布 Tag 格式非法: "${rawTag}"（必须符合 vX.Y.Z 或 vX.Y.Z-prerelease）`);
  }
  const exactMatch = parsed.fullVersion === manifestVersion;
  const prereleaseCoreMatch = parsed.isPrerelease && parsed.coreVersion === manifestVersion;
  if (!exactMatch && !prereleaseCoreMatch) {
    throw new Error(
      `发布 Tag (${rawTag}) 与清单版本号 (${manifestVersion}) 不匹配（核心版本=${parsed.coreVersion}）`
    );
  }
  return parsed;
}

/**
 * 执行发布工程校验门禁（支持 static | release | signing-gate 三种模式）。
 */
export function runReleaseSigningVerification({
  repoRoot = defaultRepoRoot,
  mode = "static",
  dir = null,
  version = null,
  tag = null,
  platform = process.platform,
  env = process.env,
  requireSigned = false,
  skipMacos = false
} = {}) {
  const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const desktopPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "desktop", "package.json"), "utf8"));
  const cargoToml = fs.readFileSync(path.join(repoRoot, "crates", "equaxis-native", "Cargo.toml"), "utf8");
  const cargoVersion = cargoToml.match(/^version\s*=\s*"([^"]+)"/m)?.[1] ?? "";
  const desktopVersion = desktopPkg.version;

  if (!desktopVersion || rootPkg.version !== desktopVersion || desktopVersion !== cargoVersion) {
    throw new Error(
      `三端版本号未对齐: root=${rootPkg.version}, desktop=${desktopVersion}, cargo=${cargoVersion}`
    );
  }

  const normalizedTag = typeof tag === "string" ? tag.trim() : "";
  if (skipMacos && normalizedTag && isStableReleaseTag(normalizedTag)) {
    throw new Error(`正式稳定发布 Tag (${normalizedTag}) 严禁启用 --skip-macos`);
  }

  if (mode === "signing-gate") {
    if (normalizedTag) {
      const parsed = parseReleaseTag(normalizedTag);
      if (!parsed.valid) {
        throw new Error(`发布 Tag 格式非法: "${normalizedTag}"（必须符合 vX.Y.Z 或 vX.Y.Z-prerelease）`);
      }
    }
    const signingGate = evaluateSigningGate({ tag: normalizedTag, platform, env });
    if (!signingGate.ok) {
      const err = new Error(signingGate.errors.join(" | "));
      err.signingGate = signingGate;
      throw err;
    }
    return {
      ok: true,
      mode,
      version: desktopVersion,
      tag: normalizedTag,
      signingGate
    };
  }

  if (normalizedTag) {
    assertTagMatchesManifestVersion(normalizedTag, desktopVersion);
  }

  const changelogPath = path.join(repoRoot, "CHANGELOG.md");
  let changelogReport = null;
  if (fs.existsSync(changelogPath) || path.resolve(repoRoot) === defaultRepoRoot) {
    if (!fs.existsSync(changelogPath)) {
      throw new Error(`缺少 CHANGELOG.md: ${changelogPath}`);
    }
    changelogReport = verifyChangelogForTag({
      changelogText: fs.readFileSync(changelogPath, "utf8"),
      tag: normalizedTag || null,
      manifestVersion: desktopVersion
    });
  }

  const buildReport = verifyDesktopBuildConfig(
    desktopPkg,
    { owner: "6Riemann9", repo: "equaxis-agent" },
    path.join(repoRoot, "desktop")
  );
  const releaseWorkflowText = fs.readFileSync(
    path.join(repoRoot, ".github", "workflows", "release.yml"),
    "utf8"
  );
  verifyReleaseWorkflowConfig(releaseWorkflowText);

  let releaseReport = null;
  if (mode === "release") {
    const resolvedDir = dir ? path.resolve(dir) : path.join(repoRoot, "release-assets");
    const resolvedVersion = version || desktopVersion;
    releaseReport = verifyReleaseArtifactsDirectory({
      dir: resolvedDir,
      version: resolvedVersion,
      requireSigned,
      requireSbom: true,
      skipMacos,
      repoRoot: resolvedVersion === desktopVersion ? repoRoot : null,
      tag: normalizedTag || null,
      platform,
      env
    });
  } else if (mode !== "static") {
    throw new Error(`未知校验模式: ${mode}（仅支持 static | release | signing-gate）`);
  }

  return {
    ok: true,
    mode,
    version: desktopVersion,
    tag: normalizedTag || null,
    changelog: changelogReport,
    build: buildReport,
    release: releaseReport,
    signingGate: normalizedTag ? evaluateSigningGate({ tag: normalizedTag, platform, env }) : null
  };
}

export function parseCliArgs(argv = []) {
  let mode = "static";
  let dir = null;
  let version = null;
  let tag = null;
  let platform = process.platform;
  let json = false;
  let requireSigned = false;
  let skipMacos = false;

  const readArgValue = (index, flagName) => {
    if (index + 1 >= argv.length) {
      throw new Error(`Missing value for ${flagName}`);
    }
    return argv[index + 1];
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--mode") {
      mode = readArgValue(i, "--mode");
      i += 1;
    } else if (arg.startsWith("--mode=")) {
      mode = arg.slice("--mode=".length);
    } else if (arg === "--dir") {
      dir = readArgValue(i, "--dir");
      i += 1;
    } else if (arg.startsWith("--dir=")) {
      dir = arg.slice("--dir=".length);
    } else if (arg === "--version") {
      version = readArgValue(i, "--version");
      i += 1;
    } else if (arg.startsWith("--version=")) {
      version = arg.slice("--version=".length);
    } else if (arg === "--tag") {
      tag = readArgValue(i, "--tag");
      i += 1;
    } else if (arg.startsWith("--tag=")) {
      tag = arg.slice("--tag=".length);
    } else if (arg === "--platform") {
      platform = readArgValue(i, "--platform");
      i += 1;
    } else if (arg.startsWith("--platform=")) {
      platform = arg.slice("--platform=".length);
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--require-signed") {
      requireSigned = true;
    } else if (arg === "--skip-macos") {
      skipMacos = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { mode, dir, version, tag, platform, json, requireSigned, skipMacos };
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  let wantsJson = false;
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    wantsJson = opts.json;
    const result = runReleaseSigningVerification(opts);
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else if (result.mode === "signing-gate") {
      for (const msg of result.signingGate.auditMessages) {
        console.log(msg);
      }
      for (const warn of result.signingGate.warnings) {
        if (process.env.GITHUB_ACTIONS === "true") {
          console.log(`::warning::${warn}`);
        } else {
          console.warn(warn);
        }
      }
      console.log(
        `release-signing: OK (mode=signing-gate, tag=${result.tag || "<none>"}, platform=${result.signingGate.platform}, requireSigning=${result.signingGate.requireSigning}, signingEnabled=${result.signingGate.signingEnabled}, notarizationEnabled=${result.signingGate.notarizationEnabled}, version=${result.version})`
      );
    } else {
      console.log(
        `release-signing: OK (mode=${result.mode}, version=${result.version}${result.tag ? `, tag=${result.tag}` : ""}, win=[${result.build.winArches.join(",")}], mac=${result.build.macArch}, linux=${result.build.linuxTarget}, publish=${result.build.publish.owner}/${result.build.publish.repo}${result.release ? `, artifacts=${result.release.sha256VerifiedCount}` : ""})`
      );
    }
  } catch (err) {
    if (wantsJson && err && typeof err === "object" && "signingGate" in err && err.signingGate) {
      console.log(JSON.stringify({ ok: false, mode: "signing-gate", signingGate: err.signingGate }, null, 2));
    }
    console.error(`release-signing: FAILED - ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
