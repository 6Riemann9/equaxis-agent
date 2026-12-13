import React, { useState } from "react";
import { Download, Upload } from "lucide-react";
import type { SettingsExportBundle } from "@shared/protocol";
import { getDesktopClient } from "../../../lib/client";
import { useT } from "../../../lib/i18n";
import {
  applySettingsToDom,
  BRAND_THEME_STORAGE_KEY,
  LOCALE_STORAGE_KEY,
  THEME_STORAGE_KEY
} from "../../../store/slices/layout-slice";
import { useDesktopStore } from "../../../store/useDesktopStore";
import { SettingRow, SettingSection, ToggleSwitch } from "../SettingsPrimitives";

export const ImportExportTab: React.FC = () => {
  const cwd = useDesktopStore((s) => s.cwd);
  const locale = useDesktopStore((s) => s.settings.appearance.locale);
  const t = useT(locale);

  const [includeSessions, setIncludeSessions] = useState(false);
  const [busy, setBusy] = useState(false);
  const [pendingBundle, setPendingBundle] = useState<SettingsExportBundle | null>(null);
  const [pendingFileName, setPendingFileName] = useState("");
  const [statusMessage, setStatusMessage] = useState<{ kind: "ok" | "err"; text: string } | null>(
    null
  );

  const handleExport = async () => {
    if (!cwd || busy) return;
    setBusy(true);
    setStatusMessage(null);
    try {
      const bundle = await getDesktopClient().settingsExport({ cwd, includeSessions });
      const json = JSON.stringify(bundle, null, 2);
      const blob = new Blob([json], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `equaxis-settings-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setStatusMessage({
        kind: "ok",
        text: t("prefs.io.exportSuccess")
      });
    } catch (err) {
      setStatusMessage({
        kind: "err",
        text: err instanceof Error ? err.message : String(err)
      });
    } finally {
      setBusy(false);
    }
  };

  const handlePickImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setStatusMessage(null);
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as SettingsExportBundle;
      if (!parsed || typeof parsed !== "object" || (!parsed.settings && !parsed.connectorPolicies)) {
        throw new Error(t("prefs.io.invalidBundle"));
      }
      setPendingBundle(parsed);
      setPendingFileName(file.name);
    } catch (err) {
      setPendingBundle(null);
      setPendingFileName("");
      setStatusMessage({
        kind: "err",
        text: err instanceof Error ? err.message : String(err)
      });
    }
  };

  const handleConfirmImport = async () => {
    if (!cwd || !pendingBundle || busy) return;
    setBusy(true);
    setStatusMessage(null);
    try {
      const res = await getDesktopClient().settingsImport({ cwd, bundle: pendingBundle });
      if (res.importedSettings) {
        const resolved = applySettingsToDom(res.importedSettings);
        try {
          localStorage.setItem(THEME_STORAGE_KEY, res.importedSettings.appearance.theme);
          localStorage.setItem(BRAND_THEME_STORAGE_KEY, resolved.brandTheme);
          localStorage.setItem(LOCALE_STORAGE_KEY, res.importedSettings.appearance.locale);
        } catch {
          // catch-ok: localStorage 不可用或配额超限时忽略外观缓存写入
        }
        useDesktopStore.setState({
          settings: res.importedSettings,
          theme: resolved.theme,
          brandTheme: resolved.brandTheme,
          themePreference: res.importedSettings.appearance.theme,
          locale: res.importedSettings.appearance.locale
        });
      }
      setPendingBundle(null);
      setPendingFileName("");
      setStatusMessage({
        kind: "ok",
        text: t("prefs.io.importSuccess", {
          settings: res.settingsUpdated ? t("prefs.io.statusUpdated") : t("prefs.io.statusSkipped"),
          policies: res.policiesUpdated ? t("prefs.io.statusMerged") : t("prefs.io.statusSkipped")
        })
      });
    } catch (err) {
      setStatusMessage({
        kind: "err",
        text: err instanceof Error ? err.message : String(err)
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      {!cwd && (
        <div className="rounded-xl border border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)] px-3.5 py-2.5 text-[12px] text-[var(--status-warn)]">
          {t("prefs.io.noWorkspaceWarning")}
        </div>
      )}

      {statusMessage && (
        <div
          className={`rounded-xl border px-3.5 py-2.5 text-[12px] ${
            statusMessage.kind === "ok"
              ? "border-[var(--status-ok)]/35 bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
              : "border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] text-[var(--status-danger)]"
          }`}
        >
          {statusMessage.text}
        </div>
      )}

      <SettingSection id="export" title={t("prefs.io.exportSection")}>
        <SettingRow
          title={t("prefs.io.includeSessions")}
          control={
            <ToggleSwitch
              checked={includeSessions}
              label="Include sessions"
              onChange={setIncludeSessions}
            />
          }
        />
        <SettingRow
          title={t("prefs.io.exportBundle")}
          control={
            <button
              type="button"
              disabled={!cwd || busy}
              onClick={() => void handleExport()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)] disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Download className="h-3.5 w-3.5" />
              <span>{t("prefs.io.exportBtn")}</span>
            </button>
          }
        />
      </SettingSection>

      <SettingSection id="import" title={t("prefs.io.importSection")}>
        <SettingRow
          title={t("prefs.io.importTitle")}
          description={
            pendingBundle ? (
              <span className="font-mono text-[var(--accent-primary)]">
                {pendingFileName} · {Object.keys(pendingBundle.connectorPolicies ?? {}).length} policies
              </span>
            ) : undefined
          }
          control={
            <div className="flex items-center gap-2">
              <label
                className={`inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-primary)] ${
                  !cwd || busy
                    ? "cursor-not-allowed opacity-50"
                    : "cursor-pointer hover:border-[var(--accent-primary)]"
                }`}
              >
                <Upload className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                <span>{t("prefs.io.chooseFile")}</span>
                <input
                  type="file"
                  accept=".json,application/json"
                  disabled={!cwd || busy}
                  className="hidden"
                  onChange={(e) => void handlePickImportFile(e)}
                />
              </label>
              {pendingBundle && (
                <button
                  type="button"
                  disabled={!cwd || busy}
                  onClick={() => void handleConfirmImport()}
                  className="rounded-lg bg-[var(--accent-primary)] px-3 py-1.5 text-[12px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {t("prefs.io.confirmApply")}
                </button>
              )}
            </div>
          }
        />
      </SettingSection>
    </div>
  );
};
