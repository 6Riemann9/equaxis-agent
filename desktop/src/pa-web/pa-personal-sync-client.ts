import type {
  PaPersonalInboxItem,
  PaPersonalReminderItem,
  PaPersonalTodoItem
} from "@shared/protocol";
import type { StorageLike } from "./pa-relay-helpers";

const PERSONAL_ENVELOPE_VERSION = 1;
const PERSONAL_ENVELOPE_ALG = "AES-256-GCM";
const STORAGE_KEY_SYNC_KEY = "eq.pa.personal.syncKey.v1";
const STORAGE_KEY_CACHE = "eq.pa.personal.cache.v1";
const STORAGE_KEY_OUTBOX = "eq.pa.personal.outbox.v1";

const ALLOWED_OFFLINE_OPS = new Set([
  "todo_create",
  "todo_update",
  "todo_delete",
  "reminder_create",
  "reminder_snooze",
  "reminder_ack",
  "inbox_mark_read",
  "personal_note"
]);

export interface EncryptedPersonalEnvelopeWeb {
  version: number;
  alg: string;
  keyId: string;
  ivB64: string;
  tagB64: string;
  ciphertextB64: string;
  rev: number;
  updatedAt: string;
}

export interface DecryptedPersonalSyncPayload {
  schemaVersion: number;
  exportedAt: string;
  profileSummary?: {
    displayName?: string;
    preferredAddress?: string;
    timezone?: string;
    nodeRole?: string;
  };
  todos: PaPersonalTodoItem[];
  reminders: PaPersonalReminderItem[];
  inbox: PaPersonalInboxItem[];
}

export interface QueuedPersonalOfflineOp {
  opId: string;
  opType: string;
  envelope: EncryptedPersonalEnvelopeWeb;
  createdAt: string;
  status: "queued" | "sent" | "settled" | "rejected";
  error?: string;
}

export interface PaWebPersonalSyncState {
  hasKey: boolean;
  keyId: string;
  primaryNodeId: string | null;
  accessDenied: boolean;
  lastError: string | null;
  lastSyncedAt: string | null;
  rev: number;
  payload: DecryptedPersonalSyncPayload | null;
  outbox: QueuedPersonalOfflineOp[];
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const clean = String(b64 ?? "").trim();
  const bin = atob(clean);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

function buildEnvelopeAad(keyId: string, rev: number): Uint8Array<ArrayBuffer> {
  const encoded = new TextEncoder().encode(`equaxis:personal:v${PERSONAL_ENVELOPE_VERSION}:${keyId}:${rev}`);
  const out = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  out.set(encoded);
  return out;
}

export async function derivePersonalKeyIdWeb(keyB64: string): Promise<string> {
  const raw = base64ToBytes(keyB64);
  if (raw.byteLength !== 32) {
    throw new Error("Personal sync key must be 32 bytes (Base64)");
  }
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", raw));
  const hex = Array.from(digest)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `pk_${hex.slice(0, 12)}`;
}

/** 使用 WebCrypto AES-256-GCM 加密低风险个人离线操作（与 Node `sync-crypto.mjs` 字节级互通）。 */
export async function encryptPersonalPayloadWeb(
  payload: unknown,
  { keyB64, keyId, rev = 0, now = new Date() }: { keyB64: string; keyId: string; rev?: number; now?: Date }
): Promise<EncryptedPersonalEnvelopeWeb> {
  const keyBytes = base64ToBytes(keyB64);
  if (keyBytes.byteLength !== 32) {
    throw new Error("Personal sync key must be 32 bytes");
  }
  const cryptoKey = await globalThis.crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "AES-GCM" },
    false,
    ["encrypt"]
  );
  const iv = new Uint8Array(new ArrayBuffer(12));
  globalThis.crypto.getRandomValues(iv);
  const plaintext = new TextEncoder().encode(JSON.stringify(payload));
  const sealed = new Uint8Array(
    await globalThis.crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: buildEnvelopeAad(keyId, rev), tagLength: 128 },
      cryptoKey,
      plaintext
    )
  );
  const tagStart = sealed.byteLength - 16;
  const ciphertext = sealed.slice(0, tagStart);
  const tag = sealed.slice(tagStart);
  return {
    version: PERSONAL_ENVELOPE_VERSION,
    alg: PERSONAL_ENVELOPE_ALG,
    keyId,
    ivB64: bytesToBase64(iv),
    tagB64: bytesToBase64(tag),
    ciphertextB64: bytesToBase64(ciphertext),
    rev,
    updatedAt: now.toISOString()
  };
}

/** 使用 WebCrypto AES-256-GCM 解密来自主节点经 Relay 转发的个人快照信封。 */
export async function decryptPersonalEnvelopeWeb(
  envelope: EncryptedPersonalEnvelopeWeb,
  keyB64: string
): Promise<DecryptedPersonalSyncPayload> {
  if (!envelope || envelope.version !== PERSONAL_ENVELOPE_VERSION || envelope.alg !== PERSONAL_ENVELOPE_ALG) {
    throw new Error("Unsupported personal envelope format");
  }
  const keyBytes = base64ToBytes(keyB64);
  if (keyBytes.byteLength !== 32) {
    throw new Error("Personal sync key must be 32 bytes");
  }
  const cryptoKey = await globalThis.crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "AES-GCM" },
    false,
    ["decrypt"]
  );
  const iv = base64ToBytes(envelope.ivB64);
  const ciphertext = base64ToBytes(envelope.ciphertextB64);
  const tag = base64ToBytes(envelope.tagB64);
  const combined = new Uint8Array(new ArrayBuffer(ciphertext.byteLength + tag.byteLength));
  combined.set(ciphertext, 0);
  combined.set(tag, ciphertext.byteLength);
  const plainBuf = await globalThis.crypto.subtle.decrypt(
    { name: "AES-GCM", iv, additionalData: buildEnvelopeAad(envelope.keyId, envelope.rev), tagLength: 128 },
    cryptoKey,
    combined
  );
  return JSON.parse(new TextDecoder().decode(plainBuf)) as DecryptedPersonalSyncPayload;
}

/**
 * 浏览器端加密 `personal_sync` 控制器：
 * - 密钥与解密缓存仅保存在本机浏览器存储，绝不上传明文至 Relay；
 * - 仅允许低风险白名单操作进入离线 Outbox，硬拒高危审批离线积压。
 */
export class PaPersonalSyncClient {
  private readonly storage: StorageLike | null;
  private readonly sendFrame: (frame: Record<string, unknown>) => boolean;
  private readonly listeners = new Set<(state: PaWebPersonalSyncState) => void>();

  private keyB64 = "";
  private keyId = "";
  private primaryNodeId: string | null = null;
  private accessDenied = false;
  private lastError: string | null = null;
  private lastSyncedAt: string | null = null;
  private rev = 0;
  private payload: DecryptedPersonalSyncPayload | null = null;
  private outbox: QueuedPersonalOfflineOp[] = [];

  constructor(opts: {
    storage?: StorageLike | null;
    sendFrame: (frame: Record<string, unknown>) => boolean;
  }) {
    this.storage = opts.storage ?? (typeof window !== "undefined" ? window.localStorage : null);
    this.sendFrame = opts.sendFrame;
    this.hydrateFromStorage();
  }

  private hydrateFromStorage(): void {
    if (!this.storage) return;
    try {
      const savedKey = this.storage.getItem(STORAGE_KEY_SYNC_KEY);
      if (savedKey) {
        const parsed = JSON.parse(savedKey) as { keyB64?: string; keyId?: string };
        if (parsed.keyB64 && parsed.keyId) {
          this.keyB64 = parsed.keyB64;
          this.keyId = parsed.keyId;
        }
      }
      const savedCache = this.storage.getItem(STORAGE_KEY_CACHE);
      if (savedCache) {
        const parsed = JSON.parse(savedCache) as {
          primaryNodeId?: string | null;
          lastSyncedAt?: string | null;
          rev?: number;
          payload?: DecryptedPersonalSyncPayload | null;
        };
        this.primaryNodeId = parsed.primaryNodeId ?? null;
        this.lastSyncedAt = parsed.lastSyncedAt ?? null;
        this.rev = Number(parsed.rev ?? 0) || 0;
        this.payload = parsed.payload ?? null;
      }
      const savedOutbox = this.storage.getItem(STORAGE_KEY_OUTBOX);
      if (savedOutbox) {
        const parsed = JSON.parse(savedOutbox);
        if (Array.isArray(parsed)) this.outbox = parsed as QueuedPersonalOfflineOp[];
      }
    } catch {
      // catch-ok: 本地缓存损坏时回退为空状态
    }
  }

  private persistCache(): void {
    if (!this.storage) return;
    try {
      this.storage.setItem(
        STORAGE_KEY_CACHE,
        JSON.stringify({
          primaryNodeId: this.primaryNodeId,
          lastSyncedAt: this.lastSyncedAt,
          rev: this.rev,
          payload: this.payload
        })
      );
      this.storage.setItem(STORAGE_KEY_OUTBOX, JSON.stringify(this.outbox.slice(-100)));
    } catch {
      // catch-ok: 存储配额受限时跳过本地缓存落盘
    }
  }

  private emit(): void {
    const snap = this.getState();
    for (const fn of this.listeners) fn(snap);
  }

  getState(): PaWebPersonalSyncState {
    return {
      hasKey: Boolean(this.keyB64 && this.keyId),
      keyId: this.keyId,
      primaryNodeId: this.primaryNodeId,
      accessDenied: this.accessDenied,
      lastError: this.lastError,
      lastSyncedAt: this.lastSyncedAt,
      rev: this.rev,
      payload: this.payload,
      outbox: [...this.outbox]
    };
  }

  subscribe(listener: (state: PaWebPersonalSyncState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async setSyncKey(rawKeyB64: string): Promise<void> {
    const clean = rawKeyB64.trim();
    const keyId = await derivePersonalKeyIdWeb(clean);
    this.keyB64 = clean;
    this.keyId = keyId;
    this.lastError = null;
    if (this.storage) {
      try {
        this.storage.setItem(STORAGE_KEY_SYNC_KEY, JSON.stringify({ keyB64: clean, keyId }));
      } catch {
        // catch-ok: 隐私浏览模式跳过持久化密钥
      }
    }
    this.emit();
    this.requestSnapshot();
  }

  clearSyncKey(): void {
    this.keyB64 = "";
    this.keyId = "";
    this.payload = null;
    this.lastError = null;
    if (this.storage) {
      try {
        this.storage.removeItem(STORAGE_KEY_SYNC_KEY);
        this.storage.removeItem(STORAGE_KEY_CACHE);
      } catch {
        // catch-ok: 忽略存储清理失败
      }
    }
    this.emit();
  }

  requestSnapshot(): boolean {
    return this.sendFrame({ type: "personal_snapshot_fetch" });
  }

  flushPendingOutbox(): void {
    for (const item of this.outbox) {
      if (item.status === "queued") {
        const ok = this.sendFrame({
          type: "personal_offline_enqueue",
          op: {
            opId: item.opId,
            opType: item.opType,
            envelope: item.envelope,
            createdAt: item.createdAt
          }
        });
        if (ok) item.status = "sent";
      }
    }
    this.persistCache();
    this.emit();
  }

  async enqueueLowRiskOp(opType: string, data: Record<string, unknown>): Promise<QueuedPersonalOfflineOp> {
    const cleanType = opType.trim().toLowerCase();
    if (!ALLOWED_OFFLINE_OPS.has(cleanType)) {
      throw new Error(`Operation "${cleanType}" is forbidden in personal offline outbox`);
    }
    if (!this.keyB64 || !this.keyId) {
      throw new Error("Personal sync key is not configured on this device");
    }
    const opId = `webop_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const now = new Date();
    const envelope = await encryptPersonalPayloadWeb(data, {
      keyB64: this.keyB64,
      keyId: this.keyId,
      rev: this.rev,
      now
    });
    const entry: QueuedPersonalOfflineOp = {
      opId,
      opType: cleanType,
      envelope,
      createdAt: now.toISOString(),
      status: "queued"
    };
    this.outbox.push(entry);
    const sent = this.sendFrame({
      type: "personal_offline_enqueue",
      op: {
        opId: entry.opId,
        opType: entry.opType,
        envelope: entry.envelope,
        createdAt: entry.createdAt
      }
    });
    if (sent) entry.status = "sent";
    this.persistCache();
    this.emit();
    return entry;
  }

  async handleRelayPersonalFrame(frame: Record<string, unknown>): Promise<void> {
    const ftype = String(frame.type ?? "");
    if (ftype === "personal_sync_error") {
      this.accessDenied = frame.code === "personal_access_denied";
      this.lastError = String(frame.error ?? frame.code ?? "personal_sync_error");
      this.emit();
      return;
    }

    if (ftype === "personal_snapshot_data" || ftype === "personal_snapshot_update") {
      this.accessDenied = false;
      if (typeof frame.primaryNodeId === "string" && frame.primaryNodeId) {
        this.primaryNodeId = frame.primaryNodeId;
      }
      const env = frame.envelope as EncryptedPersonalEnvelopeWeb | null | undefined;
      if (env && this.keyB64) {
        try {
          const decrypted = await decryptPersonalEnvelopeWeb(env, this.keyB64);
          this.payload = decrypted;
          this.rev = env.rev;
          this.lastSyncedAt = typeof frame.storedAt === "string" ? frame.storedAt : env.updatedAt;
          this.lastError = null;
        } catch (err) {
          this.lastError = err instanceof Error ? err.message : "decrypt_failed";
        }
      } else if (env && !this.keyB64) {
        this.lastError = "missing_sync_key";
      }
      this.persistCache();
      this.emit();
      return;
    }

    if (ftype === "personal_offline_ack_client") {
      const opId = String(frame.opId ?? "");
      const target = this.outbox.find((item) => item.opId === opId);
      if (target) {
        if (frame.ok) {
          target.status = "sent";
          target.error = undefined;
        } else {
          target.status = "rejected";
          target.error = String(frame.error ?? "rejected");
        }
        this.persistCache();
        this.emit();
      }
      return;
    }

    if (ftype === "personal_offline_settled") {
      const settled = new Set(
        (Array.isArray(frame.opIds) ? frame.opIds : []).map((id) => String(id))
      );
      this.outbox = this.outbox.filter((item) => !settled.has(item.opId));
      this.persistCache();
      this.emit();
      this.requestSnapshot();
    }
  }
}
