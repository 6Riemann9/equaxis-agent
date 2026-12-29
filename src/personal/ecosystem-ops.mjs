import { SUPPORTED_CHANNEL_CATALOG } from "../channels/index.mjs";
import { listMailAccounts, removeMailAccount, upsertMailAccount } from "../connectors/mail-accounts.mjs";
import { MAIL_PROVIDER_PRESETS } from "../connectors/mail-imap-smtp.mjs";
import {
  createChannelPairChallenge,
  listChannelBindings,
  revokeChannelBinding
} from "../hub-daemon/channel-bridge.mjs";
import {
  CHANNEL_FIELD_SPECS,
  readChannelConfigs,
  saveChannelConfig
} from "../hub-daemon/channel-runtime.mjs";
import { createWatcher, deleteWatcher, listWatchers } from "../hub-daemon/watcher-pool.mjs";
import {
  getPersonalVaultSecret,
  listPersonalVaultSecrets,
  setPersonalVaultSecret
} from "./credential-vault.mjs";
import { generatePersonalDigest } from "./digest-runner.mjs";
import { exportEncryptedPrimaryBackup, restoreEncryptedPrimaryBackup } from "./primary-backup.mjs";
import { getOrCreatePersonalSyncKey, getPersonalSyncKeyMeta } from "./sync-bridge.mjs";

/**
 * 聚合主节点生态配置快照（全部凭据仅返回是否已配置的布尔状态，严禁泄露任何明文密钥）。
 */
export function getPersonalEcosystemOverview({ homeDir } = {}) {
  const { channels: savedChannels } = readChannelConfigs({ homeDir });
  const bindings = listChannelBindings({ homeDir });
  const vaultNames = new Set(listPersonalVaultSecrets({ homeDir }).map((s) => s.name));

  const channels = SUPPORTED_CHANNEL_CATALOG.map((meta) => {
    const cfg = savedChannels[meta.id] ?? {};
    const spec = CHANNEL_FIELD_SPECS[meta.id] ?? { fields: [], secrets: {} };
    const secretStatus = Object.fromEntries(
      Object.entries(spec.secrets).map(([field, vaultKey]) => [
        field,
        vaultNames.has(vaultKey) || Boolean(getPersonalVaultSecret(vaultKey, { homeDir }))
      ])
    );
    return {
      ...meta,
      enabled: cfg.enabled === true,
      fields: [...spec.fields],
      secretFields: Object.keys(spec.secrets),
      config: Object.fromEntries(spec.fields.map((f) => [f, cfg[f] ?? ""])),
      secretStatus,
      bindingsCount: bindings.filter((b) => b.channel === meta.id).length
    };
  });

  const mailAccounts = listMailAccounts({ homeDir }).map((acc) => ({
    ...acc,
    hasSecret: vaultNames.has(acc.secretVaultName) || Boolean(getPersonalVaultSecret(acc.secretVaultName, { homeDir }))
  }));

  const mailPresets = Object.entries(MAIL_PROVIDER_PRESETS).map(([id, p]) => ({
    id,
    label: p.label,
    region: p.region,
    authType: p.authType,
    transport: p.transport ?? "imap_smtp",
    imapHost: p.imapHost ?? "",
    smtpHost: p.smtpHost ?? ""
  }));

  return {
    ok: true,
    syncKey: getPersonalSyncKeyMeta({ homeDir }),
    channels,
    bindings,
    mailPresets,
    mailAccounts,
    watchers: listWatchers({ homeDir })
  };
}

/**
 * 执行桌面端 Personal Home 生态配置与治理动作（统一单源入口，供 Desktop RPC 复用）。
 */
export async function executePersonalEcosystemAction({ homeDir } = {}, params = {}) {
  const action = String(params?.action ?? "").trim();

  if (action === "overview") {
    return getPersonalEcosystemOverview({ homeDir });
  }

  if (action === "sync_key_reveal") {
    const key = getOrCreatePersonalSyncKey({ homeDir, rotate: params.rotate === true });
    return { ok: true, syncKey: key };
  }

  if (action === "channel_save") {
    const res = saveChannelConfig({
      homeDir,
      channel: params.channel,
      enabled: params.enabled,
      config: params.config,
      secrets: params.secrets
    });
    return { ok: true, saved: res, overview: getPersonalEcosystemOverview({ homeDir }) };
  }

  if (action === "channel_pair_create") {
    const challenge = createChannelPairChallenge({
      homeDir,
      channel: params.channel
    });
    return { ok: true, challenge };
  }

  if (action === "channel_binding_revoke") {
    const res = revokeChannelBinding({
      homeDir,
      channel: params.channel,
      senderId: params.senderId
    });
    return { ok: true, ...res, overview: getPersonalEcosystemOverview({ homeDir }) };
  }

  if (action === "mail_account_save") {
    const record = upsertMailAccount(
      {
        id: params.id,
        label: params.label,
        provider: params.provider,
        email: params.email,
        transport: params.transport,
        authType: params.authType,
        imapHost: params.imapHost,
        imapPort: params.imapPort,
        smtpHost: params.smtpHost,
        smtpPort: params.smtpPort,
        enabled: params.enabled !== false
      },
      { homeDir }
    );
    const cleanSecret = typeof params.secret === "string" ? params.secret.trim() : "";
    let secretSaved = false;
    if (cleanSecret) {
      setPersonalVaultSecret(record.secretVaultName, cleanSecret, {
        homeDir,
        metadata: { provider: record.provider, email: record.email }
      });
      secretSaved = true;
    }
    return {
      ok: true,
      account: { ...record, hasSecret: secretSaved || Boolean(getPersonalVaultSecret(record.secretVaultName, { homeDir })) },
      secretSaved,
      overview: getPersonalEcosystemOverview({ homeDir })
    };
  }

  if (action === "mail_account_delete") {
    const res = removeMailAccount(params.id, { homeDir });
    return { ok: true, ...res, overview: getPersonalEcosystemOverview({ homeDir }) };
  }

  if (action === "watcher_create") {
    const watcher = createWatcher(
      {
        name: params.name,
        kind: params.kind,
        target: params.target,
        intervalMs: params.intervalMs
      },
      { homeDir }
    );
    return { ok: true, watcher, overview: getPersonalEcosystemOverview({ homeDir }) };
  }

  if (action === "watcher_delete") {
    const res = deleteWatcher(params.id, { homeDir });
    return { ok: true, ...res, overview: getPersonalEcosystemOverview({ homeDir }) };
  }

  if (action === "digest_run") {
    const digest = await generatePersonalDigest({
      homeDir,
      kind: params.kind === "evening" ? "evening" : "morning",
      deliver: params.deliver !== false
    });
    return { ok: digest.ok, digest };
  }

  if (action === "backup_export") {
    const bundle = exportEncryptedPrimaryBackup({
      homeDir,
      passphrase: params.passphrase,
      includeVault: params.includeVault !== false
    });
    return { ok: true, bundle };
  }

  if (action === "backup_restore") {
    const restored = restoreEncryptedPrimaryBackup(params.bundle, {
      targetHomeDir: homeDir,
      passphrase: params.passphrase,
      overwrite: params.overwrite === true
    });
    return { ok: true, restored, overview: getPersonalEcosystemOverview({ homeDir }) };
  }

  throw new Error(`Unsupported personal ecosystem action: ${action || "<empty>"}`);
}
