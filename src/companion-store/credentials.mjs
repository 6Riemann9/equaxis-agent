import path from "node:path";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { withFileLeaseSync } from "#protocol/file-lease";
import { CREDENTIAL_PREFIX, atomicWriteJson, fileStamp, mintCredentialValue, nowIso, readJson } from "./records.mjs";

export class CompanionCredentialsStore {
  #credentials = null;
  #credentialsStamp = null;

  constructor(rootDir) {
    this.rootDir = rootDir;
    this.lockFile = path.join(this.rootDir, ".credentials.lock");
  }

  credentialFile() {
    return path.join(this.rootDir, "credentials.json");
  }

  #loadCredentials({ force = false } = {}) {
    const file = this.credentialFile();
    const stamp = fileStamp(file);
    if (!force && this.#credentials !== null && this.#credentialsStamp === stamp) return this.#credentials;
    try {
      const data = readJson(file, []);
      this.#credentials = Array.isArray(data) ? data : [];
    } catch {
      this.#credentials = [];
    }
    this.#credentialsStamp = stamp;
    return this.#credentials;
  }

  #flushCredentials() {
    const file = this.credentialFile();
    atomicWriteJson(file, this.#credentials ?? [], { mode: 0o600 });
    this.#credentialsStamp = fileStamp(file);
  }

  #matchCredential(idOrPrefix) {
    const prefix = String(idOrPrefix ?? "").trim();
    const credentials = this.#loadCredentials();
    if (!prefix) {
      if (credentials.length > 1) {
        throw new Error(`ambiguous credential prefix "${idOrPrefix}" (${credentials.length} matches)`);
      }
      throw new Error("credential id or prefix is required");
    }
    const matches = credentials.filter((entry) => entry.id.startsWith(prefix));
    if (matches.length === 0) throw new Error(`no credential matches "${idOrPrefix}"`);
    if (matches.length > 1) throw new Error(`ambiguous credential prefix "${idOrPrefix}" (${matches.length} matches)`);
    return matches[0];
  }

  #mintAndAppendLocked(teammate, { label = "", ttlMs = null, rotatedFromId = null } = {}) {
    if (ttlMs !== null && (!Number.isFinite(ttlMs) || ttlMs <= 0)) {
      throw new Error("credential ttl must be a positive duration");
    }
    const minted = mintCredentialValue();
    const createdAt = nowIso();
    const credential = {
      id: randomUUID(),
      teammate: teammate.name,
      label: String(label).slice(0, 80),
      digest: minted.digest,
      createdAt,
      expiresAt: ttlMs === null ? null : new Date(Date.parse(createdAt) + ttlMs).toISOString(),
      rotatedFromId,
      lastUsedAt: null,
      revokedAt: null
    };
    this.#credentials.push(credential);
    this.#flushCredentials();
    return { credential, mint: minted.value };
  }

  issueTeammateCredential(teammate, { label = "", ttlMs = null } = {}) {
    if (ttlMs !== null && (!Number.isFinite(ttlMs) || ttlMs <= 0)) {
      throw new Error("credential ttl must be a positive duration");
    }
    return withFileLeaseSync(this.lockFile, () => {
      this.#loadCredentials({ force: true });
      return this.#mintAndAppendLocked(teammate, { label, ttlMs });
    });
  }

  rotateCredential(idOrPrefix, getTeammate, { ttlMs = null } = {}) {
    return withFileLeaseSync(this.lockFile, () => {
      this.#loadCredentials({ force: true });
      const old = this.#matchCredential(idOrPrefix);
      if (old.revokedAt) throw new Error(`credential ${old.id.slice(0, 8)} is already revoked — issue a new one instead`);
      const inheritedTtl = ttlMs === null && old.expiresAt
        ? Math.max(1, Date.parse(old.expiresAt) - Date.parse(old.createdAt))
        : ttlMs;
      const teammate = getTeammate(old.teammate);
      if (!teammate) throw new Error(`teammate "${old.teammate}" not found`);
      old.revokedAt = nowIso();
      const { credential, mint } = this.#mintAndAppendLocked(teammate, {
        label: old.label,
        ttlMs: inheritedTtl,
        rotatedFromId: old.id
      });
      return { credential, mint, previous: old };
    });
  }

  expiringCredentials({ withinMs = 7 * 24 * 3600 * 1000, now = Date.now() } = {}) {
    return this.#loadCredentials()
      .filter((entry) => !entry.revokedAt && entry.expiresAt)
      .map((entry) => ({ ...entry, expired: Date.parse(entry.expiresAt) <= now }))
      .filter((entry) => entry.expired || Date.parse(entry.expiresAt) - now <= withinMs)
      .sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt));
  }

  listCredentials() {
    return [...this.#loadCredentials()];
  }

  revokeCredential(idOrPrefix) {
    return withFileLeaseSync(this.lockFile, () => {
      this.#loadCredentials({ force: true });
      const record = this.#matchCredential(idOrPrefix);
      if (!record.revokedAt) {
        record.revokedAt = nowIso();
        this.#flushCredentials();
      }
      return record;
    });
  }

  resolveCredential(presentedValue, getTeammate) {
    if (typeof presentedValue !== "string" || !presentedValue.startsWith(CREDENTIAL_PREFIX)) return null;
    const digestBuf = createHash("sha256").update(presentedValue).digest();
    const record = this.#loadCredentials().find((entry) => {
      if (entry.revokedAt || typeof entry.digest !== "string") return false;
      try {
        const entryBuf = Buffer.from(entry.digest, "hex");
        return entryBuf.length === digestBuf.length && timingSafeEqual(entryBuf, digestBuf);
      } catch {
        return false;
      }
    });
    if (!record) return null;
    if (record.expiresAt && Date.parse(record.expiresAt) <= Date.now()) return null;
    if (!getTeammate(record.teammate)) return null;
    const stale = !record.lastUsedAt || Date.now() - Date.parse(record.lastUsedAt) > 60_000;
    if (stale) {
      const stamp = nowIso();
      record.lastUsedAt = stamp;
      try {
        withFileLeaseSync(this.lockFile, () => {
          const fresh = this.#loadCredentials({ force: true }).find((entry) => entry.id === record.id);
          if (fresh && !fresh.revokedAt) {
            fresh.lastUsedAt = stamp;
            this.#flushCredentials();
          }
        });
      } catch {
        // catch-ok: 更新凭据最近使用时间戳属于节流旁路记录，不应影响认证主流程
      }
    }
    return record;
  }
}
