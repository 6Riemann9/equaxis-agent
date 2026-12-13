import React, { useCallback, useEffect, useState } from "react";
import {
  BookOpen, FileText, FolderOpen, HardDrive, History, Package, RefreshCw, Settings, Trash2, Users,
  type LucideIcon
} from "lucide-react";
import type { StorageStatsData } from "@shared/protocol";
import { getDesktopClient } from "../../../lib/client";
import { useT, type I18nKey } from "../../../lib/i18n";
import { sanitizeUserFacingError } from "../../../lib/sanitize-notice";
import { useDesktopStore } from "../../../store/useDesktopStore";
import { SettingSection } from "../SettingsPrimitives";
import { formatBytes } from "./formatBytes";

type ClearTarget = "logs" | "cache";
const bucketDetails = new Map<string, { label: I18nKey; icon: LucideIcon; target?: ClearTarget }>([
  ["settings-meta", { label: "sys.storageMeta", icon: Settings }],
  ["sessions", { label: "sys.storageSessions", icon: History }],
  ["telemetry-logs", { label: "sys.storageLogs", icon: FileText, target: "logs" }],
  ["runtime-cache", { label: "sys.storageCache", icon: Package, target: "cache" }],
  ["skills", { label: "sys.storageSkills", icon: BookOpen }],
  ["cowork", { label: "sys.storageCowork", icon: Users }]
]);
const button = "inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--border-strong)] px-2.5 text-[13px] font-medium hover:bg-[var(--bg-hover)] disabled:opacity-50";

export const StorageTab: React.FC = () => {
  const cwd = useDesktopStore((s) => s.cwd);
  // A workspace change must discard both the previous stats and any pending confirmation.
  return <StoragePanel key={cwd} cwd={cwd} />;
};

const StoragePanel: React.FC<{ cwd: string }> = ({ cwd }) => {
  const t = useT();
  const api = getDesktopClient();
  const [stats, setStats] = useState<StorageStatsData | null>(null);
  const [busy, setBusy] = useState(Boolean(cwd));
  const [error, setError] = useState<{ key: I18nKey; msg: string } | null>(null);
  const [pending, setPending] = useState<ClearTarget | null>(null);
  const [cleared, setCleared] = useState(false);

  const load = useCallback(async (target?: ClearTarget) => {
    if (!cwd) return;
    setBusy(true);
    setError(null);
    setPending(null);
    setCleared(false);
    try {
      const result = target
        ? await api.storageClearCache({ cwd, target })
        : await api.storageStats({ cwd });
      setStats(result);
      setCleared(Boolean(target));
    } catch (err) {
      setError({ key: "sys.storageError", msg: sanitizeUserFacingError(err) });
    } finally {
      setBusy(false);
    }
  }, [api, cwd]);

  useEffect(() => { void load(); }, [load]);

  const openFolder = async (path: string) => {
    setError(null);
    try {
      await api.openPath?.(path);
    } catch (err) {
      setError({ key: "sys.storageOpenError", msg: sanitizeUserFacingError(err) });
    }
  };

  return (
    <SettingSection
      id="sys-storage"
      title={t("sys.storage")}
      action={cwd && (
        <button type="button" className={button} onClick={() => void load()} disabled={busy}>
          <RefreshCw size={15} className={busy ? "animate-spin" : ""} />
          {t("common.refresh")}
        </button>
      )}
    >
      {!cwd && <p className="p-4 text-[14px]">{t("sys.storageRequiresWorkspace")}</p>}
      {busy && !stats && <p className="p-4 text-[14px]" role="status">{t("common.loading")}</p>}
      {error && (
        <p role="alert" className="break-words bg-[var(--status-danger-soft)] p-4 text-[13px] text-[var(--status-danger)]">
          {t(error.key, { msg: error.msg })}
        </p>
      )}
      {cleared && !error && <p role="status" className="px-4 py-2 text-[13px] text-[var(--status-ok)]">{t("sys.storageCleared")}</p>}
      {stats && (
        <>
          <div className="flex items-center gap-3 px-4 py-4 text-[15px] font-semibold">
            <HardDrive size={18} className="text-[var(--accent-primary)]" />
            {t("sys.total")}
            <span className="ml-auto tabular-nums">{formatBytes(stats.totalBytes)}</span>
          </div>
          {stats.buckets.map((bucket) => {
            const meta = bucketDetails.get(bucket.id);
            const Icon = meta?.icon ?? FolderOpen;
            const label = meta ? t(meta.label) : bucket.label;
            const target = bucket.clearable && meta?.target;
            const action = t(target === "logs" ? "sys.clearLogs" : "sys.clearCache");
            return (
              <div key={bucket.id} className="space-y-3 px-4 py-3.5" data-storage-bucket={bucket.id}>
                <div className="flex flex-wrap items-center gap-3">
                  <div className="flex min-w-0 flex-[1_1_190px] items-start gap-3">
                    <Icon size={18} className="mt-0.5 shrink-0 text-[var(--text-secondary)]" />
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-baseline gap-x-2 text-[14px] font-medium">
                        {label}
                        <span className="text-[12px] font-normal text-[var(--text-muted)]">{t("sys.storageFiles", { count: bucket.files })}</span>
                      </div>
                      <div className="mt-1 truncate text-[13px] text-[var(--text-secondary)]" title={bucket.path}>{bucket.path}</div>
                    </div>
                  </div>
                  <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
                    {target && (
                      <button type="button" className={button} disabled={busy} aria-expanded={pending === target}
                        onClick={() => { setCleared(false); setPending(pending === target ? null : target); }}>
                        {pending === target ? t("common.cancel") : <><Trash2 size={14} />{action}</>}
                      </button>
                    )}
                    <span className="min-w-[76px] text-right text-[14px] tabular-nums">{formatBytes(bucket.bytes)}</span>
                    {api.isElectron && api.openPath && (
                      <button type="button" className="rounded-lg p-2 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                        title={t("sys.openFolder")} aria-label={`${t("sys.openFolder")} · ${label}`} onClick={() => void openFolder(bucket.path)}>
                        <FolderOpen size={16} />
                      </button>
                    )}
                  </div>
                </div>
                {target && pending === target && (
                  <div className="flex flex-wrap items-center gap-2 rounded-lg bg-[var(--status-warn-soft)] p-3 text-[13px]">
                    <span role="alert" className="mr-auto">{t(target === "logs" ? "sys.storageConfirmLogs" : "sys.storageConfirmCache")}</span>
                    <button type="button" className={`${button} text-[var(--status-danger)]`} disabled={busy}
                      onClick={() => void load(target)}>{action}</button>
                  </div>
                )}
              </div>
            );
          })}
        </>
      )}
    </SettingSection>
  );
};
