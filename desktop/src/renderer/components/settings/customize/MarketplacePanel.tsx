import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Lock,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  ShieldCheck
} from "lucide-react";
import type {
  MarketplaceCapability,
  MarketplaceCatalogResult,
  MarketplacePackageKind,
  MarketplacePackageSummary,
  MarketplaceReviewResult
} from "@shared/protocol";
import { getDesktopClient } from "../../../lib/client";
import { useT, type I18nKey } from "../../../lib/i18n";
import { useDesktopStore } from "../../../store/useDesktopStore";

const CAPABILITY_KEYS: Record<MarketplaceCapability, I18nKey> = {
  fsRead: "m19.marketplace.perm.fsRead",
  fsWrite: "m19.marketplace.perm.fsWrite",
  network: "m19.marketplace.perm.network",
  shell: "m19.marketplace.perm.shell",
  hooks: "m19.marketplace.perm.hooks",
  env: "m19.marketplace.perm.env"
};
const ALL_CAPABILITIES: readonly MarketplaceCapability[] = ["fsRead", "fsWrite", "network", "shell", "hooks", "env"];

export interface MarketplacePanelProps {
  initialCatalog?: MarketplaceCatalogResult | null;
  localeOverride?: "zh" | "en";
}

export const MarketplacePanel: React.FC<MarketplacePanelProps> = ({ initialCatalog = null, localeOverride }) => {
  const cwd = useDesktopStore((s) => s.cwd);
  const storeLocale = useDesktopStore((s) => s.settings.appearance.locale);
  const t = useT(localeOverride ?? storeLocale);
  const api = getDesktopClient();

  const [catalog, setCatalog] = useState<MarketplaceCatalogResult | null>(initialCatalog);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");
  const [kindFilter, setKindFilter] = useState<MarketplacePackageKind | "all">("all");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);
  const [reviews, setReviews] = useState<Record<string, MarketplaceReviewResult>>({});
  const loadSeqRef = useRef(0);
  const skipInitialFetchRef = useRef(Boolean(initialCatalog));

  const loadCatalog = useCallback(async () => {
    if (!cwd) return;
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setErrorMsg(null);
    try {
      const next = await api.marketplaceCatalog({ cwd, query, kind: kindFilter });
      if (loadSeqRef.current !== seq) return;
      setCatalog(next);
    } catch (err) {
      if (loadSeqRef.current !== seq) return;
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      if (loadSeqRef.current === seq) {
        setLoading(false);
      }
    }
  }, [api, cwd, kindFilter, query]);

  useEffect(() => {
    if (skipInitialFetchRef.current) {
      skipInitialFetchRef.current = false;
      return;
    }
    const timer = window.setTimeout(() => {
      void loadCatalog();
    }, query ? 250 : 0);
    return () => {
      window.clearTimeout(timer);
    };
  }, [loadCatalog, query]);

  useEffect(() => {
    return () => {
      loadSeqRef.current += 1;
    };
  }, []);

  const packages = useMemo(() => {
    const list = catalog?.packages ?? [];
    const q = query.trim().toLowerCase();
    return list.filter((pkg) => {
      if (kindFilter !== "all" && pkg.kind !== kindFilter) return false;
      return !q || `${pkg.id} ${pkg.summary} ${pkg.tags.join(" ")}`.toLowerCase().includes(q);
    });
  }, [catalog, kindFilter, query]);

  const runAction = async (key: string, fn: () => Promise<void>) => {
    if (!cwd || busyKey) return;
    setBusyKey(key);
    setErrorMsg(null);
    setNoticeMsg(null);
    try {
      await fn();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const handleReview = (pkg: MarketplacePackageSummary) =>
    runAction(`review:${pkg.id}`, async () => {
      const res = await api.marketplaceReview({ cwd, packageId: pkg.id, version: pkg.version, dryRun: true });
      setReviews((prev) => ({ ...prev, [pkg.id]: res }));
      if (res.ok) setNoticeMsg(t("m19.marketplace.reviewPassed", { count: res.filesWritten?.length ?? 0 }));
      else setErrorMsg(t("m19.marketplace.reviewBlocked", { code: res.code, reason: res.reason ?? res.code }));
    });

  const handleInstall = (pkg: MarketplacePackageSummary) =>
    runAction(`install:${pkg.id}`, async () => {
      const res = await api.marketplaceInstall({ cwd, packageId: pkg.id, version: pkg.version });
      if (!res.ok) {
        setErrorMsg(t("m19.marketplace.reviewBlocked", { code: res.code, reason: res.reason ?? res.code }));
        if (res.auditReport || res.verification) {
          setReviews((prev) => ({
            ...prev,
            [pkg.id]: {
              ok: false, code: res.code, reason: res.reason, dryRun: false,
              packageId: pkg.id, version: pkg.version, verification: res.verification, auditReport: res.auditReport
            }
          }));
        }
        return;
      }
      setNoticeMsg(t("m19.marketplace.installSuccess", { id: pkg.id, version: pkg.version }));
      await loadCatalog();
    });

  const handleRollback = (packageId: string, targetVersion?: string) =>
    runAction(`rollback:${packageId}`, async () => {
      const res = await api.marketplaceRollback({ cwd, packageId, targetVersion });
      if (!res.ok) {
        setErrorMsg(t("m19.marketplace.reviewBlocked", { code: res.code, reason: res.reason ?? res.code }));
        return;
      }
      setNoticeMsg(t("m19.marketplace.rollbackSuccess", { id: packageId, prev: res.previousVersion ?? "?", next: res.activeVersion ?? "?" }));
      await loadCatalog();
    });

  const sourceLabel = catalog?.source === "project"
    ? t("m19.marketplace.sourceProject")
    : catalog?.source === "url" ? t("m19.marketplace.sourceUrl") : t("m19.marketplace.sourceBuiltin");
  const lockedEntries = Object.values(catalog?.lock?.packages ?? {});
  const kindOptions: Array<{ id: MarketplacePackageKind | "all"; label: string }> = [
    { id: "all", label: t("m19.marketplace.kindAll") },
    { id: "skill", label: t("m19.marketplace.kindSkill") },
    { id: "mcp", label: t("m19.marketplace.kindMcp") },
    { id: "hook", label: t("m19.marketplace.kindHook") },
    { id: "mcp-app", label: t("m19.marketplace.kindMcpApp") }
  ];

  return (
    <section
      data-testid="marketplace-panel"
      className="space-y-3.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/65 p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-[var(--accent-primary)]" />
            <h3 className="text-[13.5px] font-semibold text-[var(--text-primary)]">{t("m19.marketplace.title")}</h3>
            <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
              {sourceLabel}
            </span>
          </div>
          <p className="mt-0.5 text-[11.5px] text-[var(--text-secondary)]">{t("m19.marketplace.desc")}</p>
        </div>
        <button
          type="button"
          onClick={() => void loadCatalog()}
          disabled={loading}
          aria-label={t("m19.marketplace.refreshAria")}
          title={t("m19.marketplace.refresh")}
          className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-[11px] font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:opacity-50"
        >
          <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
          <span>{t("m19.marketplace.refresh")}</span>
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[200px] flex-1">
          <Search className="pointer-events-none absolute top-2.5 left-2.5 h-3.5 w-3.5 text-[var(--text-muted)]" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("m19.marketplace.searchPlaceholder")}
            className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] pr-3 pl-8 text-[12px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
          />
        </div>
        <div className="flex flex-wrap gap-1">
          {kindOptions.map((opt) => (
            <button
              key={opt.id}
              type="button"
              onClick={() => setKindFilter(opt.id)}
              className={`rounded-md px-2 py-1 text-[11px] font-medium transition ${
                kindFilter === opt.id
                  ? "bg-[var(--accent-soft)] text-[var(--accent-primary)] ring-1 ring-[var(--accent-primary)]/40"
                  : "bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {errorMsg && (
        <div
          data-testid="marketplace-error-banner"
          className="flex items-center gap-2 rounded-lg border border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] px-3 py-2 text-[11.5px] text-[var(--status-danger)]"
        >
          <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {noticeMsg && (
        <div
          data-testid="marketplace-notice-banner"
          className="flex items-center gap-2 rounded-lg border border-[var(--status-ok)]/40 bg-[var(--status-ok-soft)] px-3 py-2 text-[11.5px] text-[var(--status-ok)]"
        >
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
          <span>{noticeMsg}</span>
        </div>
      )}

      {loading && !catalog ? (
        <div className="py-4 text-center text-[12px] text-[var(--text-muted)]">{t("m19.marketplace.loading")}</div>
      ) : packages.length === 0 ? (
        <div className="py-4 text-center text-[12px] text-[var(--text-muted)]">{t("m19.marketplace.empty")}</div>
      ) : (
        <div className="space-y-2.5">
          {packages.map((pkg) => {
            const declaredCaps = ALL_CAPABILITIES.filter((cap) => pkg.declaredPermissions[cap]);
            const review = reviews[pkg.id];
            const prevVersion = pkg.historyVersions[pkg.historyVersions.length - 1];
            return (
              <div
                key={`${pkg.id}@${pkg.version}`}
                data-testid={`marketplace-pkg-${pkg.id}`}
                className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-mono text-[12.5px] font-semibold text-[var(--text-primary)]">{pkg.id}</span>
                      <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                        {pkg.kind} · v{pkg.version}
                      </span>
                      <span
                        data-testid={`marketplace-sig-${pkg.id}`}
                        className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium ${
                          pkg.signatureVerified
                            ? "bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                            : "bg-[var(--status-danger-soft)] text-[var(--status-danger)]"
                        }`}
                      >
                        {pkg.signatureVerified ? <Lock className="h-2.5 w-2.5" /> : <AlertTriangle className="h-2.5 w-2.5" />}
                        {pkg.signatureVerified
                          ? t("m19.marketplace.verifiedBadge")
                          : t("m19.marketplace.untrustedBadge", { code: pkg.signatureCode })}
                      </span>
                      {pkg.installedVersion && (
                        <span className="rounded-full bg-[var(--accent-soft)] px-2 py-0.5 font-mono text-[10px] font-medium text-[var(--accent-primary)]">
                          {t("m19.marketplace.installedBadge", { version: pkg.installedVersion })}
                        </span>
                      )}
                    </div>
                    <p className="text-[11.5px] text-[var(--text-secondary)]">{pkg.summary}</p>
                    <p className="font-mono text-[10px] text-[var(--text-muted)]">
                      {t("m19.marketplace.publisherMeta", { publisher: pkg.publisher || "-", keyId: pkg.keyId })}
                    </p>
                    <div className="flex flex-wrap items-center gap-1 pt-0.5">
                      <span className="text-[10px] font-medium text-[var(--text-muted)]">{t("m19.marketplace.permissionsTitle")}:</span>
                      {declaredCaps.length === 0 ? (
                        <span className="text-[10px] text-[var(--status-ok)]">{t("m19.marketplace.permissionsNone")}</span>
                      ) : (
                        declaredCaps.map((cap) => (
                          <span
                            key={cap}
                            className="rounded border border-[var(--status-warn)]/30 bg-[var(--status-warn-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--status-warn)]"
                          >
                            {t(CAPABILITY_KEYS[cap])}
                          </span>
                        ))
                      )}
                    </div>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => void handleReview(pkg)}
                      disabled={Boolean(busyKey)}
                      className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:opacity-50"
                    >
                      {busyKey === `review:${pkg.id}` ? t("m19.marketplace.btnReviewing") : t("m19.marketplace.btnReview")}
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleInstall(pkg)}
                      disabled={!pkg.signatureVerified || Boolean(busyKey)}
                      className="inline-flex items-center gap-1 rounded-md bg-[var(--accent-primary)] px-2.5 py-1 text-[11px] font-semibold text-[var(--accent-ink)] transition hover:opacity-90 disabled:opacity-45"
                    >
                      <Download className="h-3 w-3" />
                      <span>{busyKey === `install:${pkg.id}` ? t("m19.marketplace.btnInstalling") : t("m19.marketplace.btnInstall")}</span>
                    </button>
                    {pkg.rollbackAvailable && prevVersion && (
                      <button
                        type="button"
                        onClick={() => void handleRollback(pkg.id, prevVersion)}
                        disabled={Boolean(busyKey)}
                        className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition hover:text-[var(--text-primary)] disabled:opacity-50"
                      >
                        <RotateCcw className="h-3 w-3" />
                        <span>
                          {busyKey === `rollback:${pkg.id}` ? t("m19.marketplace.btnRollingBack") : t("m19.marketplace.btnRollback", { version: prevVersion })}
                        </span>
                      </button>
                    )}
                  </div>
                </div>
                {review && (
                  <div
                    data-testid={`marketplace-audit-${pkg.id}`}
                    className={`rounded-md border px-2.5 py-1.5 text-[10.5px] ${
                      review.ok
                        ? "border-[var(--status-ok)]/30 bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                        : "border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] text-[var(--status-danger)]"
                    }`}
                  >
                    <div>{review.auditReport?.summary ?? review.reason}</div>
                    {review.auditReport?.undeclaredCapabilities?.length ? (
                      <div className="mt-0.5 font-mono">
                        {t("m19.marketplace.undeclaredList", { caps: review.auditReport.undeclaredCapabilities.join(", ") })}
                      </div>
                    ) : null}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {lockedEntries.length > 0 && (
        <div
          data-testid="marketplace-lock-summary"
          className="space-y-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-2.5"
        >
          <div className="text-[11px] font-semibold text-[var(--text-secondary)]">
            {t("m19.marketplace.lockSection", { count: lockedEntries.length })}
          </div>
          {lockedEntries.map((entry) => (
            <div key={entry.id} className="flex flex-wrap items-center justify-between gap-2 text-[10.5px]">
              <span className="font-mono text-[var(--text-primary)]">{entry.id}@{entry.activeVersion}</span>
              {entry.history.length > 0 && (
                <span className="font-mono text-[var(--text-muted)]">
                  {t("m19.marketplace.historyMeta", { versions: entry.history.map((h) => h.version).join(", ") })}
                </span>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
};
