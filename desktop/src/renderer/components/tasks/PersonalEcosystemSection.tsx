import { Archive, Eye, KeyRound, Mail, MessageCircle, RefreshCw, ShieldCheck, Sparkles, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { getDesktopClient } from "../../lib/client";
import { useT } from "../../lib/i18n";
import { useDesktopStore } from "../../store/useDesktopStore";
import { EquaxisSelect } from "../ui/EquaxisSelect";

const CARD_CLS =
  "rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3";
const INPUT_CLS =
  "rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent-primary)] focus:outline-none";
const BTN_SECONDARY_CLS =
  "inline-flex items-center gap-1.5 rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]";
const BTN_PRIMARY_CLS =
  "inline-flex items-center gap-1.5 rounded-[6px] bg-[var(--accent-primary)] px-3 py-1.5 text-[12px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50";

interface ChannelOverviewItem {
  id: string;
  name: string;
  region: string;
  transport: string;
  enabled: boolean;
  fields: string[];
  secretFields: string[];
  config: Record<string, string | number | boolean>;
  secretStatus: Record<string, boolean>;
  bindingsCount: number;
}

interface EcosystemOverview {
  syncKey: { hasKey: boolean; keyId: string };
  channels: ChannelOverviewItem[];
  bindings: Array<{ channel: string; senderId: string; displayName?: string; boundAt?: string }>;
  mailPresets: Array<{ id: string; label: string; region: string; authType: string; transport: string }>;
  mailAccounts: Array<{ id: string; label: string; provider: string; email: string; hasSecret: boolean }>;
  watchers: Array<{ id: string; name: string; kind: string; target: string; enabled: boolean }>;
}

export function PersonalEcosystemSection({ onChanged }: { onChanged?: () => void }) {
  const locale = useDesktopStore((s) => s.locale);
  const t = useT(locale);

  const [overview, setOverview] = useState<EcosystemOverview | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revealedKey, setRevealedKey] = useState<{ keyId: string; keyB64: string } | null>(null);

  const [selectedChannel, setSelectedChannel] = useState("feishu");
  const [channelEnabled, setChannelEnabled] = useState(false);
  const [channelFields, setChannelFields] = useState<Record<string, string>>({});
  const [channelSecrets, setChannelSecrets] = useState<Record<string, string>>({});
  const [pairCode, setPairCode] = useState<string | null>(null);

  const [mailProvider, setMailProvider] = useState("qq_mail");
  const [mailEmail, setMailEmail] = useState("");
  const [mailSecret, setMailSecret] = useState("");

  const [watcherName, setWatcherName] = useState("");
  const [watcherKind, setWatcherKind] = useState("rss");
  const [watcherTarget, setWatcherTarget] = useState("");

  const [backupPass, setBackupPass] = useState("");
  const [backupJson, setBackupJson] = useState("");

  const syncChannelForm = useCallback((next: EcosystemOverview, chId: string) => {
    const ch = next.channels.find((c) => c.id === chId) ?? next.channels[0];
    if (!ch) return;
    setSelectedChannel(ch.id);
    setChannelEnabled(ch.enabled);
    const nextFields: Record<string, string> = {};
    for (const f of ch.fields) nextFields[f] = String(ch.config[f] ?? "");
    setChannelFields(nextFields);
    setChannelSecrets({});
  }, []);

  const refresh = useCallback(async () => {
    setError(null);
    try {
      const res = (await getDesktopClient().paPersonalEcosystemAction({ action: "overview" })) as unknown as EcosystemOverview;
      setOverview(res);
      syncChannelForm(res, selectedChannel);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("vm.personal.loadError"));
    }
  }, [selectedChannel, syncChannelForm, t]);

  useEffect(() => {
    void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const activeChannel = overview?.channels.find((c) => c.id === selectedChannel) ?? null;

  const handleRevealSyncKey = async (rotate: boolean) => {
    setError(null);
    try {
      const res = (await getDesktopClient().paPersonalEcosystemAction({
        action: "sync_key_reveal",
        rotate
      })) as { syncKey?: { keyId: string; keyB64: string } };
      if (res.syncKey) setRevealedKey(res.syncKey);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("vm.personal.loadError"));
    }
  };

  const handleSaveChannel = async () => {
    if (!activeChannel) return;
    setError(null);
    setNotice(null);
    try {
      const res = (await getDesktopClient().paPersonalEcosystemAction({
        action: "channel_save",
        channel: activeChannel.id,
        enabled: channelEnabled,
        config: channelFields,
        secrets: channelSecrets
      })) as { overview?: EcosystemOverview };
      if (res.overview) {
        setOverview(res.overview);
        syncChannelForm(res.overview, activeChannel.id);
      }
      setNotice(t("vm.personal.eco.savedOk"));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("vm.personal.loadError"));
    }
  };

  const handleCreatePair = async () => {
    if (!activeChannel) return;
    setError(null);
    try {
      const res = (await getDesktopClient().paPersonalEcosystemAction({
        action: "channel_pair_create",
        channel: activeChannel.id
      })) as { challenge?: { code?: string } };
      setPairCode(res.challenge?.code ?? null);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("vm.personal.loadError"));
    }
  };

  const handleSaveMail = async () => {
    if (!mailEmail.trim()) return;
    setError(null);
    setNotice(null);
    try {
      const res = (await getDesktopClient().paPersonalEcosystemAction({
        action: "mail_account_save",
        provider: mailProvider,
        email: mailEmail.trim(),
        secret: mailSecret.trim() || undefined
      })) as { overview?: EcosystemOverview };
      if (res.overview) setOverview(res.overview);
      setMailEmail("");
      setMailSecret("");
      setNotice(t("vm.personal.eco.savedOk"));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("vm.personal.loadError"));
    }
  };

  const handleCreateWatcher = async () => {
    if (!watcherName.trim() || !watcherTarget.trim()) return;
    setError(null);
    try {
      const res = (await getDesktopClient().paPersonalEcosystemAction({
        action: "watcher_create",
        name: watcherName.trim(),
        kind: watcherKind,
        target: watcherTarget.trim()
      })) as { overview?: EcosystemOverview };
      if (res.overview) setOverview(res.overview);
      setWatcherName("");
      setWatcherTarget("");
      setNotice(t("vm.personal.eco.savedOk"));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("vm.personal.loadError"));
    }
  };

  const handleRunDigest = async (kind: "morning" | "evening") => {
    setError(null);
    setNotice(null);
    try {
      await getDesktopClient().paPersonalEcosystemAction({ action: "digest_run", kind, deliver: true });
      setNotice(t("vm.personal.eco.digestOk"));
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("vm.personal.loadError"));
    }
  };

  const handleExportBackup = async () => {
    if (backupPass.length < 8) return;
    setError(null);
    setNotice(null);
    try {
      const res = (await getDesktopClient().paPersonalEcosystemAction({
        action: "backup_export",
        passphrase: backupPass,
        includeVault: true
      })) as { bundle?: Record<string, unknown> & { fileCount?: number } };
      if (res.bundle) {
        setBackupJson(JSON.stringify(res.bundle, null, 2));
        setNotice(t("vm.personal.eco.backupExported", { count: String(res.bundle.fileCount ?? 0) }));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t("vm.personal.loadError"));
    }
  };

  const handleRestoreBackup = async () => {
    if (backupPass.length < 8 || !backupJson.trim()) return;
    setError(null);
    setNotice(null);
    try {
      const bundle = JSON.parse(backupJson) as Record<string, unknown>;
      await getDesktopClient().paPersonalEcosystemAction({
        action: "backup_restore",
        passphrase: backupPass,
        bundle,
        overwrite: true
      });
      setNotice(t("vm.personal.eco.backupRestored"));
      await refresh();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("vm.personal.loadError"));
    }
  };

  return (
    <div data-testid="personal-ecosystem-section" className="space-y-4">
      {error && (
        <div className="rounded-[6px] border border-[var(--status-error)]/35 bg-[var(--status-error-soft)] px-3 py-2 text-[12px] text-[var(--status-error)]">
          {error}
        </div>
      )}
      {notice && (
        <div className="rounded-[6px] border border-[var(--accent-primary)]/35 bg-[var(--bg-surface)] px-3 py-2 text-[12px] text-[var(--text-primary)]">
          {notice}
        </div>
      )}

      <section className={CARD_CLS}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="flex items-center gap-1.5 text-[13.5px] font-semibold text-[var(--text-primary)]">
              <KeyRound aria-hidden className="h-4 w-4 text-[var(--accent-primary)]" />
              <span>{t("vm.personal.eco.syncTitle")}</span>
            </h3>
            <p className="text-[12px] text-[var(--text-secondary)]">{t("vm.personal.eco.syncHint")}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-secondary)]">
              {overview?.syncKey.hasKey ? `${t("vm.personal.eco.syncReady")} · ${overview.syncKey.keyId}` : t("vm.personal.eco.syncEmpty")}
            </span>
            <button type="button" className={BTN_PRIMARY_CLS} onClick={() => void handleRevealSyncKey(false)}>
              <Eye aria-hidden className="h-3.5 w-3.5" />
              <span>{t("vm.personal.eco.syncReveal")}</span>
            </button>
            <button type="button" className={BTN_SECONDARY_CLS} onClick={() => void handleRevealSyncKey(true)}>
              <RefreshCw aria-hidden className="h-3.5 w-3.5" />
              <span>{t("vm.personal.eco.syncRotate")}</span>
            </button>
            {revealedKey && (
              <button type="button" className={BTN_SECONDARY_CLS} onClick={() => setRevealedKey(null)}>
                {t("vm.personal.eco.syncHide")}
              </button>
            )}
          </div>
        </div>
        {revealedKey && (
          <div className="grid grid-cols-1 gap-2 rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5 font-mono text-[11.5px] sm:grid-cols-3">
            <div className="truncate">Key ID: {revealedKey.keyId}</div>
            <div className="truncate sm:col-span-2">Key Base64: {revealedKey.keyB64}</div>
          </div>
        )}
      </section>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <section className={CARD_CLS}>
          <h3 className="flex items-center gap-1.5 text-[13.5px] font-semibold text-[var(--text-primary)]">
            <MessageCircle aria-hidden className="h-4 w-4 text-[var(--accent-primary)]" />
            <span>{t("vm.personal.eco.channelsTitle")}</span>
          </h3>
          <div className="flex flex-wrap items-center gap-2">
            <EquaxisSelect
              ariaLabel={t("vm.personal.eco.channelsTitle")}
              size="sm"
              className="flex-1"
              value={selectedChannel}
              options={(overview?.channels ?? []).map((c) => ({
                value: c.id,
                label: `${c.name} (${c.transport})${c.enabled ? " · ON" : ""}`
              }))}
              onChange={(nextId) => {
                setPairCode(null);
                if (overview) syncChannelForm(overview, nextId);
                else setSelectedChannel(nextId);
              }}
            />
            <label className="inline-flex items-center gap-1.5 text-[12px] text-[var(--text-secondary)]">
              <input type="checkbox" checked={channelEnabled} onChange={(e) => setChannelEnabled(e.target.checked)} />
              <span>{t("vm.personal.eco.channelEnable")}</span>
            </label>
          </div>
          {activeChannel && (
            <div className="space-y-2">
              {activeChannel.fields.map((f) => (
                <input
                  key={f}
                  type="text"
                  value={channelFields[f] ?? ""}
                  onChange={(e) => setChannelFields((prev) => ({ ...prev, [f]: e.target.value }))}
                  placeholder={f}
                  className={`${INPUT_CLS} w-full font-mono`}
                />
              ))}
              {activeChannel.secretFields.map((sf) => (
                <input
                  key={sf}
                  type="password"
                  value={channelSecrets[sf] ?? ""}
                  onChange={(e) => setChannelSecrets((prev) => ({ ...prev, [sf]: e.target.value }))}
                  placeholder={`${sf} · ${activeChannel.secretStatus[sf] ? t("vm.personal.eco.channelSecretSet") : t("vm.personal.eco.channelSecretUnset")}`}
                  className={`${INPUT_CLS} w-full font-mono`}
                />
              ))}
              <div className="flex flex-wrap gap-2">
                <button type="button" className={BTN_PRIMARY_CLS} onClick={() => void handleSaveChannel()}>
                  {t("vm.personal.eco.channelSave")}
                </button>
                <button type="button" className={BTN_SECONDARY_CLS} onClick={() => void handleCreatePair()}>
                  <ShieldCheck aria-hidden className="h-3.5 w-3.5" />
                  <span>{t("vm.personal.eco.channelPair")}</span>
                </button>
              </div>
              {pairCode && (
                <div className="rounded-[6px] border border-[var(--accent-primary)]/40 bg-[var(--bg-canvas)] px-2.5 py-2 font-mono text-[12px] text-[var(--text-primary)]">
                  {t("vm.personal.eco.channelPairHint", { code: pairCode })}
                </div>
              )}
            </div>
          )}
          <div className="space-y-1.5 pt-1">
            <div className="text-[11.5px] font-medium text-[var(--text-secondary)]">{t("vm.personal.eco.bindingsTitle")}</div>
            {!overview?.bindings.length ? (
              <p className="text-[11.5px] text-[var(--text-muted)]">{t("vm.personal.eco.bindingsEmpty")}</p>
            ) : (
              overview.bindings.map((b) => (
                <div
                  key={`${b.channel}:${b.senderId}`}
                  className="flex items-center justify-between gap-2 rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px]"
                >
                  <span className="truncate font-mono">
                    {b.channel} · {b.displayName || b.senderId}
                  </span>
                  <button
                    type="button"
                    className={BTN_SECONDARY_CLS}
                    aria-label={t("vm.personal.eco.revokeBinding")}
                    onClick={() =>
                      void getDesktopClient()
                        .paPersonalEcosystemAction({ action: "channel_binding_revoke", channel: b.channel, senderId: b.senderId })
                        .then(refresh)
                    }
                  >
                    <Trash2 aria-hidden className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))
            )}
          </div>
        </section>

        <section className={CARD_CLS}>
          <h3 className="flex items-center gap-1.5 text-[13.5px] font-semibold text-[var(--text-primary)]">
            <Mail aria-hidden className="h-4 w-4 text-[var(--accent-primary)]" />
            <span>{t("vm.personal.eco.mailTitle")}</span>
          </h3>
          <div className="space-y-2">
            <EquaxisSelect
              ariaLabel={t("vm.personal.eco.mailTitle")}
              size="sm"
              className="w-full"
              searchable
              value={mailProvider}
              options={(overview?.mailPresets ?? []).map((p) => ({
                value: p.id,
                label: `${p.label} (${p.transport})`
              }))}
              onChange={(nextProvider) => setMailProvider(nextProvider)}
            />
            <input
              type="email"
              value={mailEmail}
              onChange={(e) => setMailEmail(e.target.value)}
              placeholder={t("vm.personal.eco.mailEmailPlaceholder")}
              className={`${INPUT_CLS} w-full`}
            />
            <input
              type="password"
              value={mailSecret}
              onChange={(e) => setMailSecret(e.target.value)}
              placeholder={t("vm.personal.eco.mailSecretPlaceholder")}
              className={`${INPUT_CLS} w-full`}
            />
            <button type="button" className={BTN_PRIMARY_CLS} onClick={() => void handleSaveMail()} disabled={!mailEmail.trim()}>
              {t("vm.personal.eco.mailSave")}
            </button>
          </div>
          <div className="space-y-1.5 pt-1">
            {!overview?.mailAccounts.length ? (
              <p className="text-[11.5px] text-[var(--text-muted)]">{t("vm.personal.eco.mailEmpty")}</p>
            ) : (
              overview.mailAccounts.map((acc) => (
                <div
                  key={acc.id}
                  className="flex items-center justify-between gap-2 rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px]"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-[var(--text-primary)]">{acc.email}</div>
                    <div className="truncate font-mono text-[11px] text-[var(--text-muted)]">
                      {acc.label} · {acc.hasSecret ? "Vault OK" : "No Secret"}
                    </div>
                  </div>
                  <button
                    type="button"
                    className={BTN_SECONDARY_CLS}
                    aria-label={t("vm.personal.eco.deleteMail")}
                    onClick={() =>
                      void getDesktopClient()
                        .paPersonalEcosystemAction({ action: "mail_account_delete", id: acc.id })
                        .then(refresh)
                    }
                  >
                    <Trash2 aria-hidden className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))
            )}
          </div>
        </section>

        <section className={CARD_CLS}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="flex items-center gap-1.5 text-[13.5px] font-semibold text-[var(--text-primary)]">
              <Sparkles aria-hidden className="h-4 w-4 text-[var(--accent-primary)]" />
              <span>{t("vm.personal.eco.watchersTitle")}</span>
            </h3>
            <div className="flex gap-1.5">
              <button type="button" className={BTN_SECONDARY_CLS} onClick={() => void handleRunDigest("morning")}>
                {t("vm.personal.eco.runMorning")}
              </button>
              <button type="button" className={BTN_SECONDARY_CLS} onClick={() => void handleRunDigest("evening")}>
                {t("vm.personal.eco.runEvening")}
              </button>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <EquaxisSelect
              ariaLabel={t("vm.personal.eco.watchersTitle")}
              size="sm"
              className="w-32"
              value={watcherKind}
              options={[
                { value: "rss", label: "RSS" },
                { value: "http_json", label: "HTTP JSON" },
                { value: "http_text", label: "HTTP Text" },
                { value: "directory", label: "Directory" }
              ]}
              onChange={(nextKind) => setWatcherKind(nextKind)}
            />
            <input
              type="text"
              value={watcherName}
              onChange={(e) => setWatcherName(e.target.value)}
              placeholder={t("vm.personal.eco.watcherNamePlaceholder")}
              className={`${INPUT_CLS} min-w-[120px] flex-1`}
            />
            <input
              type="text"
              value={watcherTarget}
              onChange={(e) => setWatcherTarget(e.target.value)}
              placeholder={t("vm.personal.eco.watcherTargetPlaceholder")}
              className={`${INPUT_CLS} w-full font-mono`}
            />
            <button
              type="button"
              className={BTN_PRIMARY_CLS}
              onClick={() => void handleCreateWatcher()}
              disabled={!watcherName.trim() || !watcherTarget.trim()}
            >
              {t("vm.personal.eco.watcherAdd")}
            </button>
          </div>
          <div className="space-y-1.5">
            {!overview?.watchers.length ? (
              <p className="text-[11.5px] text-[var(--text-muted)]">{t("vm.personal.eco.watchersEmpty")}</p>
            ) : (
              overview.watchers.map((w) => (
                <div
                  key={w.id}
                  className="flex items-center justify-between gap-2 rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px]"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-[var(--text-primary)]">{w.name}</div>
                    <div className="truncate font-mono text-[11px] text-[var(--text-muted)]">
                      [{w.kind}] {w.target}
                    </div>
                  </div>
                  <button
                    type="button"
                    className={BTN_SECONDARY_CLS}
                    aria-label={t("vm.personal.eco.deleteWatcher")}
                    onClick={() =>
                      void getDesktopClient()
                        .paPersonalEcosystemAction({ action: "watcher_delete", id: w.id })
                        .then(refresh)
                    }
                  >
                    <Trash2 aria-hidden className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))
            )}
          </div>
        </section>

        <section className={CARD_CLS}>
          <h3 className="flex items-center gap-1.5 text-[13.5px] font-semibold text-[var(--text-primary)]">
            <Archive aria-hidden className="h-4 w-4 text-[var(--accent-primary)]" />
            <span>{t("vm.personal.eco.backupTitle")}</span>
          </h3>
          <div className="flex flex-wrap gap-2">
            <input
              type="password"
              value={backupPass}
              onChange={(e) => setBackupPass(e.target.value)}
              placeholder={t("vm.personal.eco.backupPassPlaceholder")}
              className={`${INPUT_CLS} min-w-[160px] flex-1`}
            />
            <button type="button" className={BTN_PRIMARY_CLS} onClick={() => void handleExportBackup()} disabled={backupPass.length < 8}>
              {t("vm.personal.eco.backupExport")}
            </button>
            <button
              type="button"
              className={BTN_SECONDARY_CLS}
              onClick={() => void handleRestoreBackup()}
              disabled={backupPass.length < 8 || !backupJson.trim()}
            >
              {t("vm.personal.eco.backupRestore")}
            </button>
          </div>
          <textarea
            rows={4}
            value={backupJson}
            onChange={(e) => setBackupJson(e.target.value)}
            placeholder={t("vm.personal.eco.backupJsonPlaceholder")}
            className={`${INPUT_CLS} w-full font-mono text-[11px]`}
          />
        </section>
      </div>
    </div>
  );
}
