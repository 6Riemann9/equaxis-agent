import React, { useEffect, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Flame,
  Lock,
  Shield,
  ShieldAlert,
  ShieldCheck
} from "lucide-react";
import { ZenModeConfirmModal } from "../../ZenModeConfirmModal";
import {
  PERMISSION_MODES,
  type PermissionMode,
  type PermissionModeMeta,
  type PrivacyOverviewData
} from "@shared/protocol";
import { getDesktopClient } from "../../../lib/client";
import { selectByLocale, useT } from "../../../lib/i18n";
import { partitionDesktopPermissionModes } from "../../../lib/permission-defaults";
import { useDesktopStore } from "../../../store/useDesktopStore";
import { SettingRow, SettingSection, ToggleSwitch } from "../SettingsPrimitives";

function PermissionIcon({ mode }: { mode: PermissionMode }) {
  switch (mode) {
    case "plan":
      return <Lock className="h-4 w-4 text-[var(--status-warn)]" />;
    case "acceptEdits":
      return <ShieldCheck className="h-4 w-4 text-[var(--status-ok)]" />;
    case "bypass":
      return <ShieldAlert className="h-4 w-4 text-[var(--status-danger)]" />;
    case "zen":
      return <Flame className="h-4 w-4 text-[var(--status-danger)]" />;
    default:
      return <Shield className="h-4 w-4 text-[var(--accent-primary)]" />;
  }
}

export const PrivacyTab: React.FC = () => {
  const cwd = useDesktopStore((s) => s.cwd);
  const settings = useDesktopStore((s) => s.settings);
  const bootstrap = useDesktopStore((s) => s.bootstrap);
  const permissionMode = useDesktopStore((s) => s.permissionMode);
  const projectDefaultPermissionMode = useDesktopStore((s) => s.projectDefaultPermissionMode);
  const permissionNotice = useDesktopStore((s) => s.permissionNotice);
  const setPermissionMode = useDesktopStore((s) => s.setPermissionMode);
  const updateSettings = useDesktopStore((s) => s.updateSettings);

  const locale = settings.appearance.locale;
  const t = useT(locale);
  const sandboxed = Boolean(bootstrap?.sandboxed);

  const [overview, setOverview] = useState<PrivacyOverviewData | null>(null);
  const [loading, setLoading] = useState(false);
  const [permError, setPermError] = useState<string | null>(null);
  const [updatingPerm, setUpdatingPerm] = useState(false);
  const [zenConfirmOpen, setZenConfirmOpen] = useState(false);
  const [advancedOverride, setAdvancedOverride] = useState<boolean | null>(null);

  const selectedPermissionMode = settings.code.defaultPermissionMode ?? permissionMode;
  const { primary, advanced, isCurrentAdvanced } = partitionDesktopPermissionModes({
    modes: PERMISSION_MODES,
    sandboxed,
    currentMode: selectedPermissionMode
  });
  const advancedOpen = advancedOverride ?? isCurrentAdvanced;

  const applyPermissionModeChange = async (nextMode: PermissionMode) => {
    setAdvancedOverride(null);
    setPermError(null);
    setUpdatingPerm(true);
    try {
      await updateSettings({ code: { defaultPermissionMode: nextMode } }, { throwOnError: true });
      if (!projectDefaultPermissionMode) {
        await setPermissionMode(nextMode, { markExplicit: false });
      }
    } catch (err) {
      setPermError(err instanceof Error ? err.message : String(err));
    } finally {
      setUpdatingPerm(false);
    }
  };

  /** 渲染单个全局默认权限模式卡片 */
  const renderPermissionOption = (meta: PermissionModeMeta) => {
    const selected = meta.id === selectedPermissionMode;
    const bypassNeedsToggle = Boolean(meta.requiresSandbox && !settings.code.allowBypassInSandbox);
    const bypassBlocked = Boolean(meta.requiresSandbox && (!sandboxed || bypassNeedsToggle));
    return (
      <button
        key={meta.id}
        type="button"
        disabled={bypassBlocked || updatingPerm}
        onClick={() => {
          if (meta.id === "zen" && selectedPermissionMode !== "zen") {
            setZenConfirmOpen(true);
            return;
          }
          void applyPermissionModeChange(meta.id);
        }}
        className={`flex w-full items-start gap-3 rounded-xl p-3.5 text-left transition-all ${
          bypassBlocked
            ? "cursor-not-allowed bg-[var(--bg-surface)]/45 opacity-50 ring-1 ring-[var(--border-subtle)]/50"
            : selected
              ? "bg-[var(--bg-active)] ring-1.5 ring-[var(--accent-primary)]"
              : "bg-[var(--bg-surface)]/75 ring-1 ring-[var(--border-subtle)]/70 hover:bg-[var(--bg-hover)] hover:ring-[var(--border-strong)]"
        }`}
      >
        <div className="mt-0.5 shrink-0">
          <PermissionIcon mode={meta.id} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-[13px] font-semibold text-[var(--text-primary)]">
                {selectByLocale(t.locale, meta.labelZh, meta.label)}
              </span>
              <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                {meta.id}
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              {meta.readOnly && (
                <span className="rounded bg-[var(--status-warn-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--status-warn)]">
                  READ-ONLY
                </span>
              )}
              {meta.id === "dontAsk" && (
                <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]">
                  {t("ccs.composer.headlessDenyBadge")}
                </span>
              )}
              {meta.requiresSandbox && (
                <span className="rounded bg-[var(--status-danger-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--status-danger)]">
                  SANDBOX ONLY
                </span>
              )}
              {meta.unrestricted && (
                <span className="rounded bg-[var(--status-danger-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--status-danger)]">
                  NO LIMITS
                </span>
              )}
              {selected && <Check className="h-4 w-4 text-[var(--accent-primary)]" />}
            </div>
          </div>
          <p className="mt-1 text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
            {!sandboxed && meta.requiresSandbox
              ? t("sandboxOnlyBypass")
              : bypassNeedsToggle && meta.requiresSandbox
                ? t("prefs.privacy.bypassDisabledInCode")
                : selectByLocale(t.locale, meta.descriptionZh, meta.description)}
          </p>
        </div>
      </button>
    );
  };

  useEffect(() => {
    if (!cwd) return;
    let cancelled = false;
    setLoading(true);
    void getDesktopClient()
      .privacyOverview({ cwd })
      .then((res) => {
        if (!cancelled) setOverview(res);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [cwd]);

  return (
    <div className="space-y-6">
      {/* 紧凑推理端点与隐私状态条 */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[var(--bg-surface)]/82 px-4 py-3 text-[12px] ring-1 ring-[var(--border-subtle)]/75">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[var(--text-secondary)]">
          <span>
            {t("prefs.privacy.endpoint")}:{" "}
            <code className="font-mono text-[var(--accent-primary)]">
              {overview?.endpointHost ?? (loading ? "..." : "local")}
            </code>
          </span>
          <span>
            Provider:{" "}
            <code className="font-mono text-[var(--text-primary)]">
              {overview?.defaultProvider ?? "—"}
            </code>
          </span>
          <span>
            OTLP:{" "}
            <code className="font-mono text-[var(--text-primary)]">
              {overview?.otlpEnabled ? overview.otlpEndpoint || "on" : t("prefs.privacy.localOnly")}
            </code>
          </span>
          <span>
            {t("prefs.privacy.redact")}:{" "}
            <code className="font-mono text-[var(--text-primary)]">
              {t("prefs.privacy.redactFullEnforced")}
            </code>
          </span>
        </div>
        <span
          className={`shrink-0 rounded-full px-2.5 py-0.5 font-mono text-[10.5px] font-medium ${
            sandboxed
              ? "bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
              : overview?.isLocalEndpoint
                ? "bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                : "bg-[var(--accent-soft)] text-[var(--accent-primary)]"
          }`}
        >
          {sandboxed
            ? t("sandboxedBadge")
            : overview?.isLocalEndpoint
              ? t("prefs.privacy.localInference")
              : t("hostBadge")}
        </span>
      </div>

      <SettingSection title={t("prefs.privacy.section")}>
        <SettingRow
          title={t("prefs.privacy.redactDiagnostics")}
          description={t("prefs.privacy.redactEnforcedDesc")}
          control={
            <ToggleSwitch
              checked
              disabled
              label="Redact diagnostics"
              onChange={() => undefined}
            />
          }
        />
        <SettingRow
          title={t("prefs.privacy.localTelemetry")}
          description={t("prefs.privacy.localTelemetryDesc")}
          control={
            <span className="rounded-full bg-[var(--status-ok-soft)] px-2.5 py-0.5 font-mono text-[10.5px] font-medium text-[var(--status-ok)]">
              {t("prefs.privacy.localTelemetryBadge")}
            </span>
          }
        />
        <SettingRow
          title={t("prefs.privacy.checkUpdatesOnStart")}
          control={
            <ToggleSwitch
              checked={settings.privacy.checkUpdatesOnStart}
              label="Check updates"
              onChange={(checkUpdatesOnStart) =>
                void updateSettings({ privacy: { checkUpdatesOnStart } })
              }
            />
          }
        />
      </SettingSection>

      {/* 4 档常用权限模式 + 高级 / 自动化折叠区（底层完整保留 7 档协议兼容性） */}
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-[13.5px] font-semibold text-[var(--text-primary)]">{t("prefs.privacy.defaultPermissionMode")}</h3>
            <p className="mt-0.5 text-[11.5px] text-[var(--text-secondary)]">{t("prefs.privacy.defaultPermissionDesc")}</p>
          </div>
          <span
            className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
              sandboxed
                ? "bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                : "bg-[var(--bg-elevated)] text-[var(--text-secondary)]"
            }`}
          >
            {sandboxed ? t("sandboxedBadge") : t("hostBadge")}
          </span>
        </div>

        {projectDefaultPermissionMode && (
          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 px-3.5 py-2 text-[11.5px] text-[var(--text-secondary)]">
            {t("prefs.privacy.projectOverrideActive", { mode: projectDefaultPermissionMode })}
          </div>
        )}

        {(permError || permissionNotice) && (
          <div className="rounded-xl border border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] px-3.5 py-2 text-[11.5px] text-[var(--status-danger)]">
            {permError || permissionNotice}
          </div>
        )}

        <div className="space-y-2">
          {primary.map(renderPermissionOption)}
        </div>

        {advanced.length > 0 && (
          <div className="rounded-xl border border-[var(--border-subtle)]/70 bg-[var(--bg-surface)]/40 p-2">
            <button
              type="button"
              data-testid="privacy-perm-advanced-toggle"
              aria-expanded={advancedOpen}
              onClick={() => setAdvancedOverride(!advancedOpen)}
              className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-[12px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <span className="flex items-center gap-2">
                {advancedOpen ? (
                  <ChevronDown className="h-3.5 w-3.5 shrink-0" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5 shrink-0" />
                )}
                <span>{t("ccs.composer.advancedPermToggle", { count: advanced.length })}</span>
              </span>
            </button>
            {advancedOpen && (
              <div data-testid="privacy-perm-advanced-list" className="mt-2 space-y-2">
                {advanced.map(renderPermissionOption)}
              </div>
            )}
          </div>
        )}
      </section>

      <ZenModeConfirmModal
        open={zenConfirmOpen}
        locale={locale}
        onCancel={() => setZenConfirmOpen(false)}
        onConfirm={() => {
          setZenConfirmOpen(false);
          void applyPermissionModeChange("zen");
        }}
      />
    </div>
  );
};
