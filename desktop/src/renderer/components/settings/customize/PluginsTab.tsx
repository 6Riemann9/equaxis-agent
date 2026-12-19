import React, { useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, Loader2, Lock, Puzzle, Search, Sparkles } from "lucide-react";
import type { ExtensionPluginItem, ExtensionsListData } from "@shared/protocol";
import { getDesktopClient } from "../../../lib/client";
import { useT } from "../../../lib/i18n";
import { useDesktopStore } from "../../../store/useDesktopStore";
import { SettingRow, SettingSection, ToggleSwitch } from "../SettingsPrimitives";
import { MarketplacePanel } from "./MarketplacePanel";
import { getCustomizeNextMessageNotice, SavedNoticeBanner } from "./SavedNoticeBanner";

const DEFAULT_SLIM_EXTENSION_IDS = [
  "companion",
  "protocol-tools",
  "doc-wiki",
  "refine",
  "automation-tools"
] as const;

export const PluginsTab: React.FC = () => {
  const cwd = useDesktopStore((s) => s.cwd);
  const locale = useDesktopStore((s) => s.settings.appearance.locale);
  const refreshGovernance = useDesktopStore((s) => s.refreshGovernance);
  const t = useT(locale);
  const api = getDesktopClient();

  const [query, setQuery] = useState("");
  const [data, setData] = useState<ExtensionsListData | null>(null);
  const [loading, setLoading] = useState(false);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const activeCwdRef = useRef(cwd);
  activeCwdRef.current = cwd;
  const saveOpSeqRef = useRef(0);

  const nextMessageNotice = getCustomizeNextMessageNotice(t.locale === "zh");

  useEffect(() => {
    saveOpSeqRef.current += 1;
    setSavingId(null);
    setSavedNotice(null);
    if (!cwd) {
      setData(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setData(null);
    setLoading(true);
    setErrorMsg(null);
    void api
      .extensionsList({ cwd })
      .then((res) => {
        if (!cancelled) setData(res);
      })
      .catch((err) => {
        if (!cancelled) {
          setData(null);
          setErrorMsg(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [cwd, api]);

  useEffect(() => {
    if (!savedNotice) return;
    const timer = setTimeout(() => setSavedNotice(null), 4500);
    return () => clearTimeout(timer);
  }, [savedNotice]);

  const filteredExtensions = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = data?.extensions ?? [];
    if (!q) return list;
    return list.filter(
      (ext) =>
        ext.id.toLowerCase().includes(q) ||
        ext.entry.toLowerCase().includes(q) ||
        ext.provides.some((p) => p.toLowerCase().includes(q))
    );
  }, [data, query]);

  const handleToggleExtension = async (ext: ExtensionPluginItem, nextEnabled: boolean) => {
    if (!cwd || loading || savingId) return;
    const reqCwd = cwd;
    const opSeq = ++saveOpSeqRef.current;
    setSavingId(ext.id);
    setErrorMsg(null);
    setSavedNotice(null);
    try {
      const updated = await api.extensionsUpdate({
        cwd: reqCwd,
        extensionId: ext.id,
        enabled: nextEnabled
      });
      if (activeCwdRef.current !== reqCwd || saveOpSeqRef.current !== opSeq) return;
      setData(updated);
      setSavedNotice(nextMessageNotice);
      await refreshGovernance(reqCwd);
    } catch (err) {
      if (activeCwdRef.current === reqCwd && saveOpSeqRef.current === opSeq) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (saveOpSeqRef.current === opSeq) {
        setSavingId(null);
      }
    }
  };

  const handleToggleSlim = async (nextSlim: boolean) => {
    if (!cwd || loading || savingId) return;
    const reqCwd = cwd;
    const opSeq = ++saveOpSeqRef.current;
    setSavingId("__slim__");
    setErrorMsg(null);
    setSavedNotice(null);
    try {
      const updated = await api.extensionsUpdate({
        cwd: reqCwd,
        slim: nextSlim
      });
      if (activeCwdRef.current !== reqCwd || saveOpSeqRef.current !== opSeq) return;
      setData(updated);
      setSavedNotice(nextMessageNotice);
      await refreshGovernance(reqCwd);
    } catch (err) {
      if (activeCwdRef.current === reqCwd && saveOpSeqRef.current === opSeq) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (saveOpSeqRef.current === opSeq) {
        setSavingId(null);
      }
    }
  };

  const slimExtensionIds =
    Array.isArray(data?.slimExtensionIds) && data.slimExtensionIds.length > 0
      ? data.slimExtensionIds
      : DEFAULT_SLIM_EXTENSION_IDS;
  const isRawProfile = data?.profile === "raw";
  const slimChecked = Boolean(data?.slimConfigured ?? data?.slim);
  const slimEnvOverride = data?.slimSource === "env";

  return (
    <div id="plugins-ext" className="space-y-5">
      <div data-testid="plugins-slim-section">
        <SettingSection
          id="plugins-slim-preset"
          title={t("m19.plugins.slimSectionTitle")}
          description={t("m19.plugins.slimSectionDesc")}
        >
          <SettingRow
            id="plugins-slim-toggle-row"
            icon={<Sparkles className="h-4 w-4 text-[var(--accent-primary)]" />}
            title={t("m19.plugins.slimToggleTitle")}
            description={
              <div className="space-y-1.5">
                <p>{t("m19.plugins.slimToggleDesc")}</p>
                <div className="flex flex-wrap gap-1.5">
                  {slimExtensionIds.map((extId) => (
                    <span
                      key={extId}
                      className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-secondary)]"
                    >
                      {extId}
                    </span>
                  ))}
                </div>
                {slimEnvOverride && (
                  <p className="text-[11.5px] font-medium text-[var(--status-warn)]">
                    {data?.slim
                      ? t("m19.plugins.slimEnvOverrideOn")
                      : t("m19.plugins.slimEnvOverrideOff")}
                  </p>
                )}
                {isRawProfile && (
                  <p className="text-[11.5px] text-[var(--text-muted)]">
                    {t("m19.plugins.slimRawHint")}
                  </p>
                )}
              </div>
            }
            control={
              <div data-testid="plugins-slim-toggle">
                <ToggleSwitch
                  checked={slimChecked}
                  disabled={!cwd || loading || savingId !== null || isRawProfile}
                  label={t("m19.plugins.slimToggleAria")}
                  onChange={(next) => void handleToggleSlim(next)}
                />
              </div>
            }
          />
        </SettingSection>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="relative min-w-[200px] flex-1">
          <Search className="pointer-events-none absolute top-2.5 left-3 h-3.5 w-3.5 text-[var(--text-muted)]" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("sx.plugins.searchPlaceholder")}
            className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] pr-3 pl-8 text-[12.5px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
          />
        </div>

        <div className="flex items-center gap-2 font-mono text-[11px]">
          <span className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[var(--text-secondary)]">
            profile: <strong className="text-[var(--accent-primary)]">{data?.profile ?? "full"}</strong>
          </span>
          <span
            title={cwd || undefined}
            className="max-w-[180px] truncate rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[var(--text-muted)]"
          >
            {cwd || t("sx.plugins.noWorkspaceBadge")}
          </span>
        </div>
      </div>

      {errorMsg && (
        <div className="rounded-xl border border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] px-3.5 py-2 text-[12px] text-[var(--status-danger)]">
          {errorMsg}
        </div>
      )}

      <SavedNoticeBanner message={savedNotice} testId="plugins-saved-notice" />

      <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/65">
        {loading && !data ? (
          <div className="flex items-center justify-center gap-2 px-4 py-8 text-[12px] text-[var(--text-muted)]">
            <Loader2 className="h-4 w-4 animate-spin" />
            <span>{t("sx.plugins.loading")}</span>
          </div>
        ) : !cwd ? (
          <div className="px-4 py-8 text-center text-[12px] text-[var(--text-muted)]">
            {t("sx.plugins.noWorkspace")}
          </div>
        ) : filteredExtensions.length === 0 ? (
          <div className="px-4 py-8 text-center text-[12px] text-[var(--text-muted)]">
            {query.trim() ? t("sx.plugins.emptyFiltered") : t("sx.plugins.empty")}
          </div>
        ) : (
          filteredExtensions.map((ext) => {
            const isFatal = ext.failureMode === "fatal";
            return (
              <div
                key={ext.id}
                className="flex flex-wrap items-start justify-between gap-3 px-4 py-3"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Puzzle className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                    <span className="font-mono text-[13px] font-semibold text-[var(--text-primary)]">
                      {ext.id}
                    </span>
                    <span className="font-mono text-[11px] text-[var(--text-muted)]">
                      ({ext.entry})
                    </span>
                    <span
                      className={`rounded-full px-2 py-0.5 font-mono text-[10px] font-medium ${
                        ext.active
                          ? "bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                          : "bg-[var(--bg-surface)] text-[var(--text-muted)]"
                      }`}
                    >
                      {ext.active ? t("sx.plugins.active") : t("sx.plugins.inactive")}
                    </span>
                    {isFatal && (
                      <span className="inline-flex items-center gap-1 rounded bg-[var(--status-warn-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--status-warn)]">
                        <Lock className="h-2.5 w-2.5" />
                        fatal core
                      </span>
                    )}
                    {ext.disabledBySlim && (
                      <span className="rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--accent-primary)]">
                        {t("m19.plugins.slimDisabledBadge")}
                      </span>
                    )}
                  </div>

                  {ext.notes && (
                    <p className="mt-1 text-[11.5px] text-[var(--text-secondary)]">{ext.notes}</p>
                  )}

                  {ext.provides.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {ext.provides.slice(0, 6).map((cap) => (
                        <span
                          key={cap}
                          className="rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]"
                        >
                          {cap}
                        </span>
                      ))}
                      {ext.provides.length > 6 && (
                        <span className="font-mono text-[10px] text-[var(--text-muted)]">
                          +{ext.provides.length - 6} more
                        </span>
                      )}
                    </div>
                  )}
                </div>

                <div className="shrink-0 pt-0.5">
                  <ToggleSwitch
                    checked={ext.enabled}
                    disabled={isFatal || loading || savingId !== null}
                    label={`Toggle extension ${ext.id}`}
                    onChange={(next) => void handleToggleExtension(ext, next)}
                  />
                </div>
              </div>
            );
          })
        )}
      </div>

      <details
        data-testid="plugins-marketplace-toggle"
        className="group rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/50"
      >
        <summary className="flex cursor-pointer list-none items-center justify-between px-4 py-2.5 text-left text-[12.5px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)]/60 hover:text-[var(--text-primary)] [&::-webkit-details-marker]:hidden">
          <span className="inline-flex items-center gap-2">
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)] transition-transform group-open:rotate-90" />
            <span>{t("sx.plugins.marketplaceToggle")}</span>
          </span>
        </summary>
        <div className="border-t border-[var(--border-subtle)] p-3">
          <MarketplacePanel />
        </div>
      </details>
    </div>
  );
};
