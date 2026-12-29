declare module "*pa-personal-sync.mjs" {
  export const PA_PERSONAL_SYNC_CAPABILITY: string;
  export const PA_PERSONAL_ENVELOPE_VERSION: number;
  export const PA_PERSONAL_ENVELOPE_ALG: string;
  export const PA_MAX_PERSONAL_ENVELOPE_BYTES: number;
  export const PA_MAX_PERSONAL_OUTBOX_OPS: number;
  export const PA_PERSONAL_ACCESS_LEVELS: readonly ["none", "read_only", "full"];
  export const PA_PERSONAL_OFFLINE_ALLOWED_OPS: readonly string[];
  export const PA_PERSONAL_FORBIDDEN_OFFLINE_OPS: readonly string[];

  export interface EncryptedPersonalEnvelope {
    version: number;
    alg: string;
    keyId: string;
    ivB64: string;
    tagB64: string;
    ciphertextB64: string;
    rev: number;
    updatedAt: string;
  }

  export interface ValidatedPersonalOfflineOp {
    opId: string;
    opType: string;
    envelope: EncryptedPersonalEnvelope;
    createdAt: string;
  }

  export function normalizePersonalAccessLevel(raw: unknown, fallback?: string): "none" | "read_only" | "full";
  export function canReadPersonalSync(level: string): boolean;
  export function canWritePersonalOffline(level: string): boolean;
  export function validateEncryptedPersonalEnvelope(
    raw: unknown
  ): { ok: true; value: EncryptedPersonalEnvelope } | { ok: false; error: string };
  export function validatePersonalOfflineOp(
    raw: unknown
  ): { ok: true; value: ValidatedPersonalOfflineOp } | { ok: false; error: string };
}
