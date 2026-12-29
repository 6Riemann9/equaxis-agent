import fs from "node:fs";
import path from "node:path";
import { resolvePersonalDataPath } from "#protocol/equaxis-paths";
import { withFileLeaseSync } from "#protocol/file-lease";
import { atomicWriteText } from "../hub-daemon/security-utils.mjs";
import {
  MAIL_PROVIDER_PRESETS,
  detectMailProviderFromEmail,
  listMailboxMessages
} from "./mail-imap-smtp.mjs";
import {
  listGmailMessages,
  listOutlookGraphMessages
} from "./mail-oauth-rest.mjs";

export function resolveMailAccountsPath({ homeDir } = {}) {
  return resolvePersonalDataPath("mail-accounts.json", { homeDir });
}

function readAccountsRaw(filePath) {
  if (!fs.existsSync(filePath)) return { schemaVersion: 1, accounts: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return { schemaVersion: 1, accounts: Array.isArray(parsed?.accounts) ? parsed.accounts : [] };
  } catch {
    // catch-ok: corrupted accounts file safely falls back to empty list
    return { schemaVersion: 1, accounts: [] };
  }
}

function writeAccountsRaw(filePath, accounts) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  atomicWriteText(filePath, `${JSON.stringify({ schemaVersion: 1, accounts }, null, 2)}\n`, { mode: 0o600 });
}

/** 新增或更新个人多邮箱账号配置（严禁落明文密码，仅保存非敏感元信息与 Vault 键名）。 */
export function upsertMailAccount(raw = {}, { homeDir, filePath } = {}) {
  const email = String(raw.email ?? "").trim();
  if (!email || !email.includes("@")) throw new Error("Valid email address is required");
  const provider = String(raw.provider ?? detectMailProviderFromEmail(email)).trim().toLowerCase();
  const preset = MAIL_PROVIDER_PRESETS[provider] ?? null;
  const id = String(raw.id ?? `${provider}:${email.toLowerCase()}`).trim().slice(0, 128);
  const transport =
    raw.transport === "gmail_rest" || raw.transport === "outlook_graph"
      ? raw.transport
      : "imap_smtp";

  const record = {
    id,
    label: String(raw.label ?? preset?.label ?? email).trim().slice(0, 80),
    provider,
    email,
    transport,
    authType: String(raw.authType ?? preset?.authType ?? "password").trim().toLowerCase(),
    secretVaultName: String(raw.secretVaultName ?? preset?.vaultSecretName ?? `mail.${provider}.authCode`).trim(),
    ...(raw.imapHost ? { imapHost: String(raw.imapHost).trim() } : {}),
    ...(raw.imapPort ? { imapPort: Number(raw.imapPort) } : {}),
    ...(raw.smtpHost ? { smtpHost: String(raw.smtpHost).trim() } : {}),
    ...(raw.smtpPort ? { smtpPort: Number(raw.smtpPort) } : {}),
    ...(raw.apiBaseUrl ? { apiBaseUrl: String(raw.apiBaseUrl).trim() } : {}),
    ...(raw.useTls !== undefined ? { useTls: Boolean(raw.useTls) } : {}),
    enabled: raw.enabled !== false,
    updatedAt: new Date().toISOString()
  };

  const targetPath = filePath ? path.resolve(filePath) : resolveMailAccountsPath({ homeDir });
  withFileLeaseSync(`${targetPath}.lock`, () => {
    const store = readAccountsRaw(targetPath);
    const idx = store.accounts.findIndex((a) => a?.id === id);
    if (idx >= 0) store.accounts[idx] = record;
    else store.accounts.push(record);
    writeAccountsRaw(targetPath, store.accounts);
  });
  return record;
}

export function listMailAccounts({ homeDir, filePath } = {}) {
  const targetPath = filePath ? path.resolve(filePath) : resolveMailAccountsPath({ homeDir });
  return readAccountsRaw(targetPath).accounts;
}

export function removeMailAccount(id, { homeDir, filePath } = {}) {
  const cleanId = String(id ?? "").trim();
  const targetPath = filePath ? path.resolve(filePath) : resolveMailAccountsPath({ homeDir });
  return withFileLeaseSync(`${targetPath}.lock`, () => {
    const store = readAccountsRaw(targetPath);
    const before = store.accounts.length;
    store.accounts = store.accounts.filter((a) => a?.id !== cleanId);
    if (store.accounts.length !== before) writeAccountsRaw(targetPath, store.accounts);
    return { deleted: store.accounts.length < before };
  });
}

/** 聚合拉取全部已绑定国内外邮箱（IMAP / Gmail REST / Outlook Graph）的最新邮件。 */
export async function listUnifiedInboxAcrossAccounts({ homeDir, filePath, limitPerAccount = 5, fetchImpl = fetch } = {}) {
  const accounts = listMailAccounts({ homeDir, filePath }).filter((a) => a?.enabled);
  const items = [];
  const errors = [];

  for (const acc of accounts) {
    try {
      let res;
      if (acc.transport === "gmail_rest") {
        res = await listGmailMessages(
          { secretVaultName: acc.secretVaultName, homeDir, apiBaseUrl: acc.apiBaseUrl, fetchImpl },
          { limit: limitPerAccount }
        );
      } else if (acc.transport === "outlook_graph") {
        res = await listOutlookGraphMessages(
          { secretVaultName: acc.secretVaultName, homeDir, apiBaseUrl: acc.apiBaseUrl, fetchImpl },
          { limit: limitPerAccount }
        );
      } else {
        res = await listMailboxMessages(acc, { homeDir, limit: limitPerAccount });
      }
      for (const msg of res.messages ?? []) {
        items.push({ accountId: acc.id, accountLabel: acc.label, provider: acc.provider, ...msg });
      }
    } catch (err) {
      errors.push({ accountId: acc.id, provider: acc.provider, error: err instanceof Error ? err.message : String(err) });
    }
  }

  return { ok: errors.length === 0, accountCount: accounts.length, messages: items, errors };
}
