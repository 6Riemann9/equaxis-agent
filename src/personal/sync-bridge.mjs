import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { resolvePersonalDataPath } from "#protocol/equaxis-paths";
import { withFileLease } from "#protocol/file-lease";
import { validatePersonalOfflineOp } from "#protocol/pa-personal-sync";
import { appendInboxItem, listInboxItems, markInboxRead } from "./inbox-store.mjs";
import { readPersonalProfile } from "./profile-store.mjs";
import { ackReminder, createReminder, listReminders, snoozeReminder } from "./reminder-store.mjs";
import { getPersonalVaultSecret, setPersonalVaultSecret } from "./credential-vault.mjs";
import { decryptPersonalEnvelope, encryptPersonalPayload, generatePersonalSyncKey } from "./sync-crypto.mjs";
import { createPersonalTodo, deletePersonalTodo, listPersonalTodos, updatePersonalTodo } from "./todo-store.mjs";

const MAX_APPLIED_OP_IDS = 1000;

function resolveAppliedOpsPath({ homeDir, env = process.env, platform = process.platform } = {}) {
  return resolvePersonalDataPath("applied-sync-ops.json", { homeDir, env, platform });
}

function readAppliedOpsUnsafe(filePath) {
  if (!fs.existsSync(filePath)) return { schemaVersion: 1, rev: 0, appliedOpIds: [] };
  const raw = JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
  return {
    schemaVersion: 1,
    rev: Number.isSafeInteger(raw?.rev) && raw.rev >= 0 ? raw.rev : 0,
    appliedOpIds: Array.isArray(raw?.appliedOpIds) ? raw.appliedOpIds.map(String) : []
  };
}

function writeAppliedOpsAtomic(filePath, state) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
  try {
    fs.renameSync(tmp, filePath);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/**
 * 打包主节点用于加密同步的个人状态快照。
 * 硬隐私边界：仅打包精简 profile 元信息、待办、提醒与收件箱摘要，
 * 严禁打包 `~/.equaxis/personal/memory/` 个人记忆原文或任何 OAuth/Vault 凭据！
 */
export function buildPersonalSyncPayload({ homeDir, env = process.env, platform = process.platform } = {}) {
  const profile = readPersonalProfile({ homeDir, env, platform });
  return {
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    profileSummary: {
      displayName: profile.displayName,
      preferredAddress: profile.preferredAddress,
      timezone: profile.timezone,
      nodeRole: profile.nodeRole,
      quietHours: profile.quietHours,
      digestSchedule: profile.digestSchedule
    },
    todos: listPersonalTodos({ homeDir, env, platform }, { includeClosed: false }),
    reminders: listReminders({ homeDir, env, platform }, { includeCompleted: false }),
    inbox: listInboxItems({ homeDir, env, platform }, { limit: 60 })
  };
}

/** 打包并加密主节点最新个人快照，同时单调递增 rev。 */
export async function buildEncryptedPersonalSnapshot(
  { homeDir, env = process.env, platform = process.platform, keyB64, keyId, now = new Date() }
) {
  const ledgerPath = resolveAppliedOpsPath({ homeDir, env, platform });
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true, mode: 0o700 });
  const rev = await withFileLease(`${ledgerPath}.lock`, () => {
    const ledger = readAppliedOpsUnsafe(ledgerPath);
    ledger.rev += 1;
    writeAppliedOpsAtomic(ledgerPath, ledger);
    return ledger.rev;
  });
  const payload = buildPersonalSyncPayload({ homeDir, env, platform });
  return encryptPersonalPayload(payload, { keyB64, keyId, rev, now });
}

/**
 * 主节点消费来自 Relay `personal_outbox` 的加密低风险离线操作（幂等防重 + 严格拒批高危操作）。
 */
export async function applyEncryptedOfflineOps(
  { homeDir, env = process.env, platform = process.platform, keyB64, now = new Date() },
  ops = []
) {
  const ledgerPath = resolveAppliedOpsPath({ homeDir, env, platform });
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true, mode: 0o700 });
  const appliedOpIds = [];
  const skippedOpIds = [];
  const rejected = [];

  for (const rawOp of Array.isArray(ops) ? ops : []) {
    const check = validatePersonalOfflineOp(rawOp);
    if (!check.ok) {
      rejected.push({ opId: rawOp?.opId ?? "", error: check.error });
      continue;
    }
    const { opId, opType, envelope } = check.value;
    const alreadyApplied = await withFileLease(`${ledgerPath}.lock`, () => {
      const ledger = readAppliedOpsUnsafe(ledgerPath);
      return ledger.appliedOpIds.includes(opId);
    });
    if (alreadyApplied) {
      skippedOpIds.push(opId);
      continue;
    }

    let data;
    try {
      data = decryptPersonalEnvelope(envelope, { keyB64 });
    } catch (err) {
      rejected.push({ opId, error: err instanceof Error ? err.message : "decrypt_failed" });
      continue;
    }

    const ctx = { homeDir, env, platform, now };
    try {
      if (opType === "todo_create") {
        await createPersonalTodo(ctx, data);
      } else if (opType === "todo_update") {
        await updatePersonalTodo(ctx, data);
      } else if (opType === "todo_delete") {
        await deletePersonalTodo(ctx, { id: data?.id });
      } else if (opType === "reminder_create") {
        await createReminder(ctx, data);
      } else if (opType === "reminder_snooze") {
        await snoozeReminder(ctx, { id: data?.id, delay: data?.delay ?? "in 15m" });
      } else if (opType === "reminder_ack") {
        await ackReminder(ctx, { id: data?.id });
      } else if (opType === "inbox_mark_read") {
        await markInboxRead(ctx, { id: data?.id, all: data?.all === true });
      } else if (opType === "personal_note") {
        await appendInboxItem(ctx, {
          kind: "capture",
          title: data?.title || "快速记事",
          body: data?.body || data?.text || "",
          deliveryMode: "digest_later",
          dedupKey: `note:${opId}`,
          sourceRef: data?.sourceRef
        });
      }
      await withFileLease(`${ledgerPath}.lock`, () => {
        const ledger = readAppliedOpsUnsafe(ledgerPath);
        if (!ledger.appliedOpIds.includes(opId)) {
          ledger.appliedOpIds.push(opId);
          if (ledger.appliedOpIds.length > MAX_APPLIED_OP_IDS) {
            ledger.appliedOpIds = ledger.appliedOpIds.slice(ledger.appliedOpIds.length - MAX_APPLIED_OP_IDS);
          }
          writeAppliedOpsAtomic(ledgerPath, ledger);
        }
      });
      appliedOpIds.push(opId);
    } catch (err) {
      rejected.push({ opId, error: err instanceof Error ? err.message : "apply_failed" });
    }
  }

  return { appliedOpIds, skippedOpIds, rejected };
}

const VAULT_SYNC_KEY_B64 = "personal.syncKeyB64";
const VAULT_SYNC_KEY_ID = "personal.syncKeyId";

/** 读取已存个人加密同步密钥的非敏感元信息（不回显密文）。 */
export function getPersonalSyncKeyMeta({ homeDir, env = process.env } = {}) {
  const keyId = getPersonalVaultSecret(VAULT_SYNC_KEY_ID, { homeDir, env });
  const hasKey = Boolean(keyId && getPersonalVaultSecret(VAULT_SYNC_KEY_B64, { homeDir, env }));
  return { hasKey, keyId: hasKey ? keyId : "" };
}

/**
 * 在主节点加密 Vault 中获取或生成 32 字节个人 E2E 同步密钥（`rotate: true` 时强制轮换）。
 */
export function getOrCreatePersonalSyncKey({ homeDir, env = process.env, rotate = false } = {}) {
  if (!rotate) {
    const existingKey = getPersonalVaultSecret(VAULT_SYNC_KEY_B64, { homeDir, env });
    const existingId = getPersonalVaultSecret(VAULT_SYNC_KEY_ID, { homeDir, env });
    if (existingKey && existingId) {
      return { keyB64: existingKey, keyId: existingId, created: false };
    }
  }
  const fresh = generatePersonalSyncKey();
  setPersonalVaultSecret(VAULT_SYNC_KEY_B64, fresh.keyB64, {
    homeDir,
    env,
    metadata: { purpose: "personal_e2e_sync", keyId: fresh.keyId }
  });
  setPersonalVaultSecret(VAULT_SYNC_KEY_ID, fresh.keyId, {
    homeDir,
    env,
    metadata: { purpose: "personal_e2e_sync_id" }
  });
  return { keyB64: fresh.keyB64, keyId: fresh.keyId, created: true };
}
