import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolvePersonalDataPath } from "#protocol/equaxis-paths";
import { withFileLeaseSync } from "#protocol/file-lease";
import { atomicWriteText } from "../hub-daemon/security-utils.mjs";

const VAULT_ALG = "aes-256-gcm";
const VAULT_VERSION = 1;
const SAFE_SECRET_NAME_RE = /^[a-zA-Z0-9._:/-]{1,128}$/;

export function resolvePersonalVaultPath({ homeDir } = {}) {
  return resolvePersonalDataPath("vault.enc.json", { homeDir });
}

export function resolvePersonalVaultKeyPath({ homeDir } = {}) {
  return resolvePersonalDataPath(".vault.key", { homeDir });
}

function getOrCreateMasterKey({ homeDir, env = process.env } = {}) {
  const envKey = String(env?.EQUAXIS_PERSONAL_VAULT_KEY_B64 ?? "").trim();
  if (envKey) {
    const buf = Buffer.from(envKey, "base64");
    if (buf.length !== 32) {
      throw new Error("EQUAXIS_PERSONAL_VAULT_KEY_B64 must decode to exactly 32 bytes");
    }
    return buf;
  }
  const keyPath = resolvePersonalVaultKeyPath({ homeDir });
  if (fs.existsSync(keyPath)) {
    const existing = Buffer.from(fs.readFileSync(keyPath, "utf8").trim(), "base64");
    if (existing.length === 32) return existing;
    throw new Error("Corrupted personal vault master key file");
  }
  const fresh = crypto.randomBytes(32);
  fs.mkdirSync(path.dirname(keyPath), { recursive: true });
  atomicWriteText(keyPath, `${fresh.toString("base64")}\n`, { mode: 0o600 });
  return fresh;
}

function assertValidSecretName(name) {
  const clean = String(name ?? "").trim();
  if (!SAFE_SECRET_NAME_RE.test(clean)) {
    throw new Error(`Invalid credential vault secret name: ${clean || "<empty>"}`);
  }
  return clean;
}

function encryptSecretValue(plaintext, { name, key }) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(VAULT_ALG, key, iv);
  cipher.setAAD(Buffer.from(`equaxis:personal-vault:v${VAULT_VERSION}:${name}`, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(String(plaintext), "utf8")), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    v: VAULT_VERSION,
    alg: VAULT_ALG,
    ivB64: iv.toString("base64"),
    tagB64: tag.toString("base64"),
    ciphertextB64: ciphertext.toString("base64")
  };
}

function decryptSecretValue(sealed, { name, key }) {
  if (!sealed || sealed.v !== VAULT_VERSION || sealed.alg !== VAULT_ALG) {
    throw new Error(`Unsupported vault entry format for ${name}`);
  }
  const iv = Buffer.from(String(sealed.ivB64 ?? ""), "base64");
  const tag = Buffer.from(String(sealed.tagB64 ?? ""), "base64");
  const ciphertext = Buffer.from(String(sealed.ciphertextB64 ?? ""), "base64");
  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error(`Invalid vault entry envelope for ${name}`);
  }
  const decipher = crypto.createDecipheriv(VAULT_ALG, key, iv);
  decipher.setAAD(Buffer.from(`equaxis:personal-vault:v${VAULT_VERSION}:${name}`, "utf8"));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

function readVaultRaw(vaultPath) {
  if (!fs.existsSync(vaultPath)) return { schemaVersion: 1, entries: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(vaultPath, "utf8"));
    const entries = parsed?.entries && typeof parsed.entries === "object" && !Array.isArray(parsed.entries)
      ? parsed.entries
      : {};
    return { schemaVersion: 1, entries };
  } catch {
    // catch-ok: corrupted vault file fails closed without leaking partial secrets
    throw new Error("Personal credential vault file is corrupted");
  }
}

function writeVaultRaw(vaultPath, vault) {
  fs.mkdirSync(path.dirname(vaultPath), { recursive: true });
  atomicWriteText(vaultPath, `${JSON.stringify(vault, null, 2)}\n`, { mode: 0o600 });
}

/**
 * 将飞书 AppSecret、QQ 邮箱授权码、CalDAV 密码等个人连接器凭据以 AES-256-GCM 密文存入主节点本机 Vault。
 */
export function setPersonalVaultSecret(name, secretValue, { metadata = {}, homeDir, env } = {}) {
  const cleanName = assertValidSecretName(name);
  const cleanVal = String(secretValue ?? "");
  if (!cleanVal) {
    throw new Error("Secret value cannot be empty");
  }
  const vaultPath = resolvePersonalVaultPath({ homeDir });
  return withFileLeaseSync(`${vaultPath}.lock`, () => {
    const key = getOrCreateMasterKey({ homeDir, env });
    const vault = readVaultRaw(vaultPath);
    const now = new Date().toISOString();
    const safeMeta = metadata && typeof metadata === "object" && !Array.isArray(metadata)
      ? Object.fromEntries(
          Object.entries(metadata)
            .filter(([k, v]) => typeof k === "string" && (typeof v === "string" || typeof v === "number" || typeof v === "boolean"))
            .slice(0, 16)
        )
      : {};
    vault.entries[cleanName] = {
      sealed: encryptSecretValue(cleanVal, { name: cleanName, key }),
      metadata: safeMeta,
      updatedAt: now
    };
    writeVaultRaw(vaultPath, vault);
    return { name: cleanName, updatedAt: now };
  });
}

/** 读取并解密指定个人凭据（若未配置返回 null，若密文被篡改或密钥不匹配直接抛错）。 */
export function getPersonalVaultSecret(name, { homeDir, env } = {}) {
  const cleanName = assertValidSecretName(name);
  const vaultPath = resolvePersonalVaultPath({ homeDir });
  if (!fs.existsSync(vaultPath)) return null;
  const key = getOrCreateMasterKey({ homeDir, env });
  const vault = readVaultRaw(vaultPath);
  const entry = vault.entries[cleanName];
  if (!entry) return null;
  return decryptSecretValue(entry.sealed, { name: cleanName, key });
}

/** 仅列出已存凭据名称与非敏感元信息，严禁返回明文值。 */
export function listPersonalVaultSecrets({ homeDir } = {}) {
  const vaultPath = resolvePersonalVaultPath({ homeDir });
  if (!fs.existsSync(vaultPath)) return [];
  const vault = readVaultRaw(vaultPath);
  return Object.entries(vault.entries).map(([name, entry]) => ({
    name,
    metadata: entry?.metadata ?? {},
    updatedAt: entry?.updatedAt ?? null
  }));
}

export function deletePersonalVaultSecret(name, { homeDir } = {}) {
  const cleanName = assertValidSecretName(name);
  const vaultPath = resolvePersonalVaultPath({ homeDir });
  if (!fs.existsSync(vaultPath)) return { deleted: false };
  return withFileLeaseSync(`${vaultPath}.lock`, () => {
    const vault = readVaultRaw(vaultPath);
    if (!Object.prototype.hasOwnProperty.call(vault.entries, cleanName)) {
      return { deleted: false };
    }
    delete vault.entries[cleanName];
    writeVaultRaw(vaultPath, vault);
    return { deleted: true };
  });
}
