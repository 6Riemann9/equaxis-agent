import React, { useEffect, useState } from "react";
import { Check, Lock, Shield, ShieldAlert, ShieldCheck } from "lucide-react";
import {
  PERMISSION_MODES,
  type PermissionMode,
  type PrivacyOverviewData
} from "@shared/protocol";
import { getDesktopClient } from "../../../lib/client";
import { selectByLocale, useT } from "../../../lib/i18n";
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
    default:
      return <Shield className="h-4 w-4 text-[var(--accent-primary)]" />;
  }
}

export const PrivacyTab: React.FC = () => {
  const cwd = useDesktopStore((s) => s.cwd);
  const settings = useDesktopStore((s) => s.settings);
  const bootstrap = useDesktopStore((s) => s.bootstrap);
  const permissionMode = useDesktopStore((s) => s.permissionMode);
  const setPermissionMode = useDesktopStore((s) => s.setPermissionMode);
  const updateSettings = useDesktopStore((s) => s.updateSettings);

  const locale = settings.appearance.locale;
  const t = useT(locale);
  const sandboxed = Boolean(bootstrap?.sandboxed);

  const [overview, setOverview] = useState<PrivacyOverviewData | null>(null);
  const [loading, setLoading] = useState(false);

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
              {settings.privacy.redactDiagnostics ? "full" : "minimal"}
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
          control={
            <ToggleSwitch
              checked={settings.privacy.redactDiagnostics}
              label="Redact diagnostics"
              onChange={(redactDiagnostics) =>
                void updateSettings({ privacy: { redactDiagnostics } })
              }
            />
          }
        />
        <SettingRow
          title={t("prefs.privacy.localTelemetry")}
          control={
            <ToggleSwitch
              checked={settings.privacy.localTelemetryEnabled}
              label="Local telemetry"
              onChange={(localTelemetryEnabled) =>
                void updateSettings({ privacy: { localTelemetryEnabled } })
              }
            />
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

      {/* 6 档权限护栏与沙箱策略（完整保留原功能） */}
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

        <div className="space-y-2">
          {PERMISSION_MODES.map((meta) => {
            const selected = meta.id === (settings.code.defaultPermissionMode ?? permissionMode);
            const bypassNeedsToggle = Boolean(meta.requiresSandbox && !settings.code.allowBypassInSandbox);
            const bypassBlocked = Boolean(meta.requiresSandbox && (!sandboxed || bypassNeedsToggle));
            return (
              <button
                key={meta.id}
                type="button"
                disabled={bypassBlocked}
                onClick={() => {
                  void updateSettings({ code: { defaultPermissionMode: meta.id } });
                  void setPermissionMode(meta.id, { markExplicit: false });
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
                      {meta.requiresSandbox && (
                        <span className="rounded bg-[var(--status-danger-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--status-danger)]">
                          SANDBOX ONLY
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
          })}
        </div>
      </section>
    </div>
  );
};
