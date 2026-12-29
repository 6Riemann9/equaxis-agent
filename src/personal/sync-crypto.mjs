import crypto from "node:crypto";
import {
  PA_PERSONAL_ENVELOPE_ALG,
  PA_PERSONAL_ENVELOPE_VERSION,
  validateEncryptedPersonalEnvelope
} from "#protocol/pa-personal-sync";

function decodeKey(keyB64) {
  const buf = Buffer.from(String(keyB64 ?? "").trim(), "base64");
  if (buf.length !== 32) {
    throw new Error("Personal sync key must be 32 bytes (AES-256-GCM)");
  }
  return buf;
}

function buildEnvelopeAad(keyId, rev) {
  return Buffer.from(`equaxis:personal:v${PA_PERSONAL_ENVELOPE_VERSION}:${keyId}:${rev}`, "utf8");
}

/** 生成 32 字节 AES-256-GCM 个人同步密钥与确定性短 keyId。 */
export function generatePersonalSyncKey() {
  const raw = crypto.randomBytes(32);
  const keyB64 = raw.toString("base64");
  const keyId = `pk_${crypto.createHash("sha256").update(raw).digest("hex").slice(0, 12)}`;
  return { keyB64, keyId };
}

/** 将个人快照或低风险离线操作加密为标准 AES-256-GCM 信封（含 AAD 防篡改与重放换位）。 */
export function encryptPersonalPayload(payload, { keyB64, keyId, rev = 0, now = new Date() }) {
  const key = decodeKey(keyB64);
  const cleanKeyId = String(keyId ?? "").trim();
  if (!cleanKeyId) throw new Error("keyId is required");
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(buildEnvelopeAad(cleanKeyId, rev));
  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  const envelope = {
    version: PA_PERSONAL_ENVELOPE_VERSION,
    alg: PA_PERSONAL_ENVELOPE_ALG,
    keyId: cleanKeyId,
    ivB64: iv.toString("base64"),
    tagB64: tag.toString("base64"),
    ciphertextB64: ciphertext.toString("base64"),
    rev,
    updatedAt: (now instanceof Date ? now : new Date(now)).toISOString()
  };
  const checked = validateEncryptedPersonalEnvelope(envelope);
  if (!checked.ok) {
    throw new Error(`Encrypted personal envelope failed validation: ${checked.error}`);
  }
  return checked.value;
}

/** 校验结构并解密 AES-256-GCM 个人信封（任意字节篡改或密钥不匹配即拒绝）。 */
export function decryptPersonalEnvelope(envelope, { keyB64 }) {
  const checked = validateEncryptedPersonalEnvelope(envelope);
  if (!checked.ok) {
    throw new Error(`Invalid personal envelope: ${checked.error}`);
  }
  const env = checked.value;
  const key = decodeKey(keyB64);
  const iv = Buffer.from(env.ivB64, "base64");
  const tag = Buffer.from(env.tagB64, "base64");
  const ciphertext = Buffer.from(env.ciphertextB64, "base64");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(buildEnvelopeAad(env.keyId, env.rev));
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  return JSON.parse(plaintext);
}
