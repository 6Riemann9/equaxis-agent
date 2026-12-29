import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  resolvePersonalDataPath,
  resolvePersonalHomeDir
} from "#protocol/equaxis-paths";
import { atomicWriteText } from "../hub-daemon/security-utils.mjs";

export const PRIMARY_BACKUP_FORMAT = "equaxis-personal-primary-backup";
export const PRIMARY_BACKUP_VERSION = 1;
const SCRYPT_PARAMS = Object.freeze({ N: 16384, r: 8, p: 1 });
const MAX_BACKUP_FILES = 500;
const MAX_FILE_BYTES = 2 * 1024 * 1024;

function sha256Buf(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function deriveKey(passphrase, saltBuf, params = SCRYPT_PARAMS) {
  const clean = String(passphrase ?? "");
  if (clean.length < 8) {
    throw new Error("Backup passphrase must be at least 8 characters");
  }
  return crypto.scryptSync(clean, saltBuf, 32, {
    N: params.N,
    r: params.r,
    p: params.p
  });
}

function collectPersonalBackupFiles(personalRoot, { includeVault = true } = {}) {
  const files = [];
  if (!fs.existsSync(personalRoot)) return files;

  function walk(dir, depth) {
    if (depth > 6 || files.length >= MAX_BACKUP_FILES) return;
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.length >= MAX_BACKUP_FILES) break;
      if (entry.isSymbolicLink()) continue;
      if (entry.name === "workspace" || entry.name.endsWith(".lock") || entry.name.endsWith(".tmp")) continue;
      if (!includeVault && (entry.name === "vault.enc.json" || entry.name === ".vault.key")) continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(personalRoot, full).replace(/\\/g, "/");
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile()) {
        const st = fs.statSync(full);
        if (st.size > MAX_FILE_BYTES) continue;
        const data = fs.readFileSync(full);
        files.push({
          relPath: rel,
          sha256: sha256Buf(data),
          sizeBytes: data.length,
          contentB64: data.toString("base64")
        });
      }
    }
  }

  walk(personalRoot, 0);
  return files;
}

/**
 * 将主节点 `~/.equaxis/personal/` 个人状态（档案、待办、提醒、收件箱、常驻授权、监控、记忆及可选加密凭据库）
 * 打包并使用 `scrypt + AES-256-GCM` 加密为可离线迁移备份包。
 */
export function exportEncryptedPrimaryBackup({
  homeDir,
  passphrase,
  includeVault = true,
  now = new Date()
} = {}) {
  const personalRoot = resolvePersonalHomeDir(homeDir);
  const files = collectPersonalBackupFiles(personalRoot, { includeVault });
  const exportedAt = (now instanceof Date ? now : new Date(now)).toISOString();

  const manifest = {
    format: PRIMARY_BACKUP_FORMAT,
    version: PRIMARY_BACKUP_VERSION,
    exportedAt,
    includeVault: Boolean(includeVault),
    fileCount: files.length,
    files
  };

  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = deriveKey(passphrase, salt, SCRYPT_PARAMS);
  const aad = Buffer.from(`${PRIMARY_BACKUP_FORMAT}:v${PRIMARY_BACKUP_VERSION}`, "utf8");

  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad);
  const plaintext = Buffer.from(JSON.stringify(manifest), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  return {
    format: PRIMARY_BACKUP_FORMAT,
    version: PRIMARY_BACKUP_VERSION,
    kdf: "scrypt",
    kdfParams: { ...SCRYPT_PARAMS },
    alg: "aes-256-gcm",
    saltB64: salt.toString("base64"),
    ivB64: iv.toString("base64"),
    tagB64: tag.toString("base64"),
    ciphertextB64: ciphertext.toString("base64"),
    exportedAt,
    fileCount: files.length
  };
}

/**
 * 校验并解密主节点迁移备份包，逐文件验真 `sha256` 并经 `resolvePersonalDataPath` 阻断路径穿越后原子还原至目标主节点。
 */
export function restoreEncryptedPrimaryBackup(
  bundle,
  { targetHomeDir, passphrase, overwrite = false } = {}
) {
  if (!bundle || bundle.format !== PRIMARY_BACKUP_FORMAT || bundle.version !== PRIMARY_BACKUP_VERSION) {
    throw new Error("Unsupported or invalid primary backup bundle format");
  }
  if (bundle.kdf !== "scrypt" || bundle.alg !== "aes-256-gcm") {
    throw new Error("Unsupported backup encryption algorithm");
  }
  const salt = Buffer.from(String(bundle.saltB64 ?? ""), "base64");
  const iv = Buffer.from(String(bundle.ivB64 ?? ""), "base64");
  const tag = Buffer.from(String(bundle.tagB64 ?? ""), "base64");
  const ciphertext = Buffer.from(String(bundle.ciphertextB64 ?? ""), "base64");
  if (salt.length !== 16 || iv.length !== 12 || tag.length !== 16) {
    throw new Error("Malformed encrypted backup envelope");
  }

  const key = deriveKey(passphrase, salt, bundle.kdfParams ?? SCRYPT_PARAMS);
  const aad = Buffer.from(`${PRIMARY_BACKUP_FORMAT}:v${PRIMARY_BACKUP_VERSION}`, "utf8");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  const manifest = JSON.parse(plaintext);

  if (!Array.isArray(manifest?.files)) {
    throw new Error("Invalid backup manifest file list");
  }

  // 两阶段校验：先全量验证路径安全性、哈希完整性与覆写冲突，再落盘避免半成品状态
  const validated = [];
  for (const item of manifest.files) {
    const rel = String(item?.relPath ?? "").trim();
    if (!rel || rel.includes("..") || path.isAbsolute(rel) || rel.includes("\0")) {
      throw new Error(`Unsafe relative path in backup bundle: ${rel}`);
    }
    const targetAbs = resolvePersonalDataPath(rel, { homeDir: targetHomeDir });
    const data = Buffer.from(String(item?.contentB64 ?? ""), "base64");
    const actualHash = sha256Buf(data);
    if (actualHash !== item.sha256) {
      throw new Error(`Checksum mismatch for backup entry: ${rel}`);
    }
    if (!overwrite && fs.existsSync(targetAbs)) {
      throw new Error(`Target file already exists (set overwrite: true to replace): ${rel}`);
    }
    validated.push({ relPath: rel, targetAbs, data });
  }

  for (const entry of validated) {
    fs.mkdirSync(path.dirname(entry.targetAbs), { recursive: true, mode: 0o700 });
    atomicWriteText(entry.targetAbs, entry.data, { mode: 0o600 });
  }

  return {
    ok: true,
    restoredCount: validated.length,
    exportedAt: manifest.exportedAt,
    files: validated.map((v) => v.relPath)
  };
}
