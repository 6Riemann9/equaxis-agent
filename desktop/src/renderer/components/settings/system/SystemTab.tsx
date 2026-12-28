import React, { useEffect, useRef, useState } from "react";
import { FileArchive, FolderOpen, Globe, Loader2, RefreshCw, Server, Wifi } from "lucide-react";
import type {
  DiagnosticBundleExportResult,
  NetworkProfile,
  ProxyMode,
  UpdateCheckResult,
  UpdateDownloadResult,
  UpdateInstallResult,
  WindowCloseBehavior
} from "@shared/protocol";
import { getDesktopClient } from "../../../lib/client";
import { useT } from "../../../lib/i18n";
import { NETWORK_PROFILE_OPTIONS, normalizeNetworkProfile, resolveNetworkProfilePolicy } from "../../../lib/network-profile";
import { useDesktopStore } from "../../../store/useDesktopStore";
import { SegmentedControl, SettingRow, SettingSection, ToggleSwitch } from "../SettingsPrimitives";
import { SystemUpdateSection } from "../SystemUpdateSection";
import { formatBytes } from "./formatBytes";

export const SystemTab: React.FC = () => {
  const cwd = useDesktopStore((s) => s.cwd);
  const bootstrap = useDesktopStore((s) => s.bootstrap);
  const settings = useDesktopStore((s) => s.settings);
  const updateSettings = useDesktopStore((s) => s.updateSettings);
  const storeUpdateStatus = useDesktopStore((s) => s.updateStatus);
  const storeCheckingUpdates = useDesktopStore((s) => s.checkingUpdates);

  const locale = settings.appearance.locale;
  const t = useT(locale);
  const engineOk = Boolean(bootstrap?.engineHealth?.ok);
  const api = getDesktopClient();

  const [updateChannel, setUpdateChannel] = useState<"stable" | "beta">(
    storeUpdateStatus?.channel === "beta" ? "beta" : "stable"
  );
  const [localUpdateStatus, setLocalUpdateStatus] = useState<UpdateCheckResult | null>(null);
  const [checkingUpdatesLocal, setCheckingUpdatesLocal] = useState(false);
  const [downloadingUpdate, setDownloadingUpdate] = useState(false);
  const [downloadResult, setDownloadResult] = useState<UpdateDownloadResult | null>(null);
  const [installingUpdate, setInstallingUpdate] = useState(false);
  const [installResult, setInstallResult] = useState<UpdateInstallResult | null>(null);
  const [exportingDiag, setExportingDiag] = useState(false);
  const [diagResult, setDiagResult] = useState<DiagnosticBundleExportResult | null>(null);
  const [diagError, setDiagError] = useState<string | null>(null);

  const handleExportDiagnostics = async () => {
    if (typeof api.diagnosticsExportBundle !== "function") {
      setDiagError(t("diag.unsupported"));
      return;
    }
    setExportingDiag(true);
    setDiagError(null);
    try {
      const res = await api.diagnosticsExportBundle({ cwd });
      setDiagResult(res);
    } catch (err) {
      setDiagError(t("diag.exportFailed", { error: err instanceof Error ? err.message : String(err) }));
    } finally {
      setExportingDiag(false);
    }
  };

  const rawUpdateStatus = localUpdateStatus ?? storeUpdateStatus;
  const effectiveUpdateStatus =
    rawUpdateStatus && (!rawUpdateStatus.channel || rawUpdateStatus.channel === updateChannel)
      ? rawUpdateStatus
      : null;
  const isCheckingUpdates = checkingUpdatesLocal || storeCheckingUpdates;

  const [proxyModeDraft, setProxyModeDraft] = useState<ProxyMode>(settings.system.proxyMode);
  const [proxyUrlDraft, setProxyUrlDraft] = useState(settings.system.proxyUrl);
  const [proxyBypassDraft, setProxyBypassDraft] = useState(settings.system.proxyBypassRules);
  const [proxySaving, setProxySaving] = useState(false);
  const [proxyError, setProxyError] = useState<string | null>(null);
  const [proxySaved, setProxySaved] = useState(false);
  const [networkError, setNetworkError] = useState<string | null>(null);
  const proxySavedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (proxySavedTimerRef.current) clearTimeout(proxySavedTimerRef.current);
    };
  }, []);

  const networkProfile = normalizeNetworkProfile(settings.system.networkProfile);
  const networkPolicy = resolveNetworkProfilePolicy(networkProfile);
  const handleNetworkProfileChange = async (profile: NetworkProfile) => {
    setNetworkError(null);
    try {
      await updateSettings({ system: { networkProfile: profile } }, { throwOnError: true });
    } catch (err) {
      setNetworkError(err instanceof Error ? err.message : t("m18.net.saveFailed"));
    }
  };

  useEffect(() => {
    setProxyModeDraft(settings.system.proxyMode);
    setProxyUrlDraft(settings.system.proxyUrl);
    setProxyBypassDraft(settings.system.proxyBypassRules);
  }, [
    settings.system.proxyMode,
    settings.system.proxyUrl,
    settings.system.proxyBypassRules
  ]);

  const handleProxyModeChange = async (mode: ProxyMode) => {
    const prevMode = settings.system.proxyMode;
    setProxyModeDraft(mode);
    setProxyError(null);
    setProxySaved(false);
    if (mode !== "custom") {
      try {
        await updateSettings({ system: { proxyMode: mode } }, { throwOnError: true });
      } catch (err) {
        setProxyModeDraft(prevMode);
        setProxyError(err instanceof Error ? err.message : String(err));
      }
    }
  };

  const handleSaveCustomProxy = async () => {
    const trimmedUrl = proxyUrlDraft.trim();
    if (!trimmedUrl) {
      setProxyError(t("sys.proxyUrlRequired"));
      return;
    }
    setProxySaving(true);
    setProxyError(null);
    setProxySaved(false);
    try {
      await updateSettings(
        {
          system: {
            proxyMode: "custom",
            proxyUrl: trimmedUrl,
            proxyBypassRules: proxyBypassDraft.trim() || "localhost;127.0.0.1;[::1]"
          }
        },
        { throwOnError: true }
      );
      setProxySaved(true);
      if (proxySavedTimerRef.current) clearTimeout(proxySavedTimerRef.current);
      proxySavedTimerRef.current = setTimeout(() => {
        proxySavedTimerRef.current = null;
        setProxySaved(false);
      }, 2000);
    } catch (err) {
      setProxyError(err instanceof Error ? err.message : String(err));
    } finally {
      setProxySaving(false);
    }
  };

  const handleCheckUpdates = async () => {
    if (isCheckingUpdates) return;
    setCheckingUpdatesLocal(true);
    setDownloadResult(null);
    setInstallResult(null);
    try {
      const res = await api.systemCheckUpdates({ channel: updateChannel });
      setLocalUpdateStatus(res);
      useDesktopStore.setState({ updateStatus: res, checkingUpdates: false });
    } catch (err) {
      const fallback: UpdateCheckResult = {
        ok: false,
        currentVersion: bootstrap?.equaxisVersion ?? "0.0.0",
        hasUpdate: false,
        channel: updateChannel,
        checkedAt: new Date().toISOString(),
        error: err instanceof Error ? err.message : String(err)
      };
      setLocalUpdateStatus(fallback);
      useDesktopStore.setState({ updateStatus: fallback, checkingUpdates: false });
    } finally {
      setCheckingUpdatesLocal(false);
    }
  };

  const handleDownloadUpdate = async () => {
    if (downloadingUpdate) return;
    const targetChannel = effectiveUpdateStatus?.channel ?? updateChannel;
    setDownloadingUpdate(true);
    setDownloadResult(null);
    setInstallResult(null);
    try {
      const res = await api.systemDownloadUpdate({ channel: targetChannel });
      setDownloadResult(res);
    } catch (err) {
      setDownloadResult({
        ok: false,
        version: effectiveUpdateStatus?.latestVersion ?? "",
        channel: targetChannel,
        filePath: "",
        byteLength: 0,
        sha256Hex: "",
        sha512Base64: "",
        differentialUsed: false,
        reusedBytes: 0,
        downloadedBytes: 0,
        error: err instanceof Error ? err.message : String(err)
      });
    } finally {
      setDownloadingUpdate(false);
    }
  };

  const handleInstallUpdate = async () => {
    if (installingUpdate) return;
    const targetChannel = downloadResult?.channel ?? effectiveUpdateStatus?.channel ?? updateChannel;
    setInstallingUpdate(true);
    setInstallResult(null);
    try {
      const res = await api.systemInstallUpdate({ channel: targetChannel });
      setInstallResult(res);
    } catch (err) {
      setInstallResult({
        ok: false,
        version: downloadResult?.version ?? effectiveUpdateStatus?.latestVersion ?? "",
        channel: targetChannel,
        filePath: downloadResult?.filePath ?? "",
        launched: false,
        willQuit: false,
        error: err instanceof Error ? err.message : String(err)
      });
    } finally {
      setInstallingUpdate(false);
    }
  };

  return (
    <div className="space-y-6">
      <SettingSection id="sys-version" title={t("sys.sectionTitle")}>
        <SettingRow
          title={t("sys.appVersion")}
          description={
            <span className="font-mono text-[11px] text-[var(--text-muted)]">
              Runtime {bootstrap?.piVersion ?? "—"} · Rust Native{" "}
              {engineOk
                ? `${bootstrap?.engineHealth?.version ?? "ready"} (${bootstrap?.engineHealth?.latencyMs?.toFixed(1) ?? "<1"}ms)`
                : t("engineUnavailable")}
            </span>
          }
          control={
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-[13px] font-semibold text-[var(--text-primary)]">
                v{bootstrap?.equaxisVersion ?? "1.5.0"}
              </span>
              <SegmentedControl<"stable" | "beta">
                value={updateChannel}
                disabled={isCheckingUpdates || downloadingUpdate || installingUpdate}
                onChange={(channel) => {
                  setUpdateChannel(channel);
                  setLocalUpdateStatus(null);
                  useDesktopStore.setState({ updateStatus: null });
                  setDownloadResult(null);
                  setInstallResult(null);
                }}
                options={[
                  { value: "stable", label: t("sys.channelStable") },
                  { value: "beta", label: t("sys.channelBeta") }
                ]}
              />
              <button
                type="button"
                data-testid="system-check-updates-btn"
                disabled={isCheckingUpdates}
                onClick={() => void handleCheckUpdates()}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 text-[11.5px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)] disabled:opacity-50"
              >
                {isCheckingUpdates ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="h-3.5 w-3.5" />
                )}
                <span>{t("sys.checkUpdates")}</span>
              </button>
            </div>
          }
        />

        <SystemUpdateSection
          isZh={t.locale === "zh"}
          updateStatus={effectiveUpdateStatus}
          downloadResult={downloadResult}
          installResult={installResult}
          downloadingUpdate={downloadingUpdate}
          installingUpdate={installingUpdate}
          canOpenExternal={Boolean(api.openExternal)}
          canOpenPath={Boolean(api.isElectron && api.openPath)}
          formatBytes={formatBytes}
          onDownloadUpdate={() => void handleDownloadUpdate()}
          onInstallUpdate={() => void handleInstallUpdate()}
          onOpenExternal={(url) => void api.openExternal?.(url)}
          onOpenPath={(targetPath) => void api.openPath?.(targetPath)}
        />

        <SettingRow
          title={t("sys.runOnStartup")}
          control={
            <ToggleSwitch
              checked={settings.system.runOnStartup}
              label="Run on startup"
              onChange={(runOnStartup) => void updateSettings({ system: { runOnStartup } })}
            />
          }
        />

        <SettingRow
          title={t("sys.systemTray")}
          control={
            <ToggleSwitch
              checked={settings.system.systemTray}
              label="System tray"
              onChange={(systemTray) => void updateSettings({ system: { systemTray } })}
            />
          }
        />

        <SettingRow
          title={t("sys.closeBehavior")}
          description={
            settings.system.closeBehavior === "tray" && !settings.system.systemTray
              ? t("sys.closeBehaviorNeedsTray")
              : t("sys.closeBehaviorDesc")
          }
          control={
            <SegmentedControl<WindowCloseBehavior>
              value={settings.system.closeBehavior}
              onChange={(closeBehavior) => void updateSettings({ system: { closeBehavior } })}
              options={[
                { value: "tray", label: t("sys.minimizeToTray") },
                { value: "quit", label: t("sys.quitApp") }
              ]}
            />
          }
        />

        <SettingRow
          title={t("sys.keepAwake")}
          control={
            <ToggleSwitch
              checked={settings.system.keepComputerAwake}
              label="Keep computer awake"
              onChange={(keepComputerAwake) =>
                void updateSettings({ system: { keepComputerAwake } })
              }
            />
          }
        />

        <SettingRow
          icon={<Server className="h-4 w-4 text-[var(--accent-primary)]" />}
          title={t("sys.hubManaged")}
          description={t("sys.hubManagedDesc")}
          control={
            <ToggleSwitch
              checked={Boolean(settings.system.hubDaemonManaged)}
              label={t("sys.hubManaged")}
              onChange={(hubDaemonManaged) =>
                void updateSettings({ system: { hubDaemonManaged } })
              }
            />
          }
        />

        <SettingRow
          title={t("sys.detachOnQuit")}
          description={
            settings.system.hubDaemonManaged
              ? t("sys.detachOnQuitDescOn")
              : t("sys.detachOnQuitDescOff")
          }
          control={
            <ToggleSwitch
              checked={settings.system.detachOnQuit !== false}
              disabled={!settings.system.hubDaemonManaged}
              label={t("sys.detachOnQuit")}
              onChange={(detachOnQuit) => void updateSettings({ system: { detachOnQuit } })}
            />
          }
        />

        <SettingRow
          icon={<FileArchive className="h-4 w-4 text-[var(--accent-primary)]" />}
          title={t("diag.exportTitle")}
          description={t("diag.exportDesc")}
          control={
            <button
              type="button"
              data-testid="export-diagnostics-bundle-btn"
              onClick={() => void handleExportDiagnostics()}
              disabled={exportingDiag}
              aria-label={t("diag.exportBtn")}
              className="flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
            >
              {exportingDiag ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <FileArchive className="h-3.5 w-3.5" />}
              <span>{exportingDiag ? t("diag.exportingBtn") : t("diag.exportBtn")}</span>
            </button>
          }
        />

        {(diagResult || diagError) && (
          <div
            data-testid="diagnostics-export-feedback"
            className={`mt-2 flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-[11.5px] ${
              diagError
                ? "border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] text-[var(--status-danger)]"
                : "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)]"
            }`}
          >
            <span className="min-w-0 flex-1 truncate font-mono">
              {diagError || t("diag.exportSuccess", { path: diagResult!.filePath, size: formatBytes(diagResult!.byteLength), count: diagResult!.redactedCount })}
            </span>
            {diagResult && !diagError && api.isElectron && typeof api.openPath === "function" && (
              <button
                type="button"
                onClick={() => void api.openPath?.(diagResult.filePath)}
                title={t("diag.openFolder")}
                aria-label={t("diag.openFolder")}
                className="shrink-0 rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <FolderOpen className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        )}
      </SettingSection>

      <SettingSection
        id="sys-network"
        title={t("m18.net.sectionTitle")}
        description={t("m18.net.sectionDesc")}
      >
        <SettingRow
          icon={<Wifi className="h-4 w-4 text-[var(--accent-primary)]" />}
          title={t("m18.net.profileLabel")}
          description={t("m18.net.profileDesc")}
          control={
            <SegmentedControl<NetworkProfile>
              value={networkProfile}
              onChange={(profile) => void handleNetworkProfileChange(profile)}
              options={NETWORK_PROFILE_OPTIONS.map((opt) => ({
                value: opt.value,
                label: t(opt.labelKey)
              }))}
            />
          }
        />
        <div
          data-testid="network-profile-policy-summary"
          className="space-y-1 border-t border-[var(--border-subtle)]/70 bg-[var(--bg-canvas)]/35 px-4 py-2.5 text-[11.5px] text-[var(--text-secondary)]"
        >
          <div>
            {t(
              NETWORK_PROFILE_OPTIONS.find((item) => item.value === networkProfile)?.descKey ??
                "m18.net.onlineDesc"
            )}
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-[var(--text-muted)]">
            <span>
              {networkPolicy.allowAutoUpdateCheck
                ? t("m18.net.policyAutoUpdateAllowed")
                : t("m18.net.policyAutoUpdateDisabled")}
            </span>
            <span>
              {networkPolicy.allowRemoteMcpProbe
                ? t("m18.net.policyMcpAllowed")
                : t("m18.net.policyMcpDisabled")}
            </span>
            <span>
              {networkPolicy.localModelsOnly
                ? t("m18.net.policyModelsLocalOnly")
                : t("m18.net.policyModelsAll")}
            </span>
            <span>
              {t("m18.net.policyPollInterval", { ms: networkPolicy.recommendedPollIntervalMs })}
            </span>
          </div>
          {networkError && (
            <div className="text-[11px] text-[var(--status-danger)]">{networkError}</div>
          )}
        </div>
      </SettingSection>

      <SettingSection
        id="sys-proxy"
        title={t("sys.networkProxy")}
        description={t("sys.networkProxyDesc")}
      >
        <SettingRow
          icon={<Globe className="h-4 w-4 text-[var(--accent-primary)]" />}
          title={t("sys.proxyMode")}
          description={t("sys.proxyModeDesc")}
          control={
            <SegmentedControl<ProxyMode>
              value={proxyModeDraft}
              onChange={(mode) => void handleProxyModeChange(mode)}
              options={[
                { value: "system", label: t("sys.proxySystem") },
                { value: "direct", label: t("sys.proxyDirect") },
                { value: "custom", label: t("sys.proxyCustom") }
              ]}
            />
          }
        />

        {proxyError && (
          <div
            role="alert"
            data-testid="system-proxy-error"
            className="mx-4 my-2.5 rounded-lg border border-[var(--status-danger)]/40 bg-[var(--status-danger)]/10 px-3 py-2 text-[12px] text-[var(--status-danger)]"
          >
            {proxyError}
          </div>
        )}

        {proxyModeDraft === "custom" && (
          <div className="space-y-3 bg-[var(--bg-canvas)]/40 px-4 py-3.5">

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label className="text-[12px] font-medium text-[var(--text-primary)]">
                  {t("sys.proxyUrlLabel")}
                </label>
                <input
                  type="text"
                  value={proxyUrlDraft}
                  onChange={(e) => setProxyUrlDraft(e.target.value)}
                  placeholder="http://127.0.0.1:7890"
                  className="h-8 w-full rounded-lg border border-[var(--border-strong)]/80 bg-[var(--bg-input)] px-3 font-mono text-[12px] text-[var(--text-primary)] outline-none transition-all focus:border-[var(--accent-primary)] focus:ring-2 focus:ring-[var(--accent-soft)]"
                />
              </div>
              <div className="space-y-1.5">
                <label className="text-[12px] font-medium text-[var(--text-primary)]">
                  {t("sys.proxyBypassLabel")}
                </label>
                <input
                  type="text"
                  value={proxyBypassDraft}
                  onChange={(e) => setProxyBypassDraft(e.target.value)}
                  placeholder="localhost;127.0.0.1;[::1]"
                  className="h-8 w-full rounded-lg border border-[var(--border-strong)]/80 bg-[var(--bg-input)] px-3 font-mono text-[12px] text-[var(--text-primary)] outline-none transition-all focus:border-[var(--accent-primary)] focus:ring-2 focus:ring-[var(--accent-soft)]"
                />
              </div>
            </div>

            <div className="flex items-center justify-between gap-2 text-[11.5px] text-[var(--text-muted)]">
              <span>{t("sys.proxyHint")}</span>
              <button
                type="button"
                data-testid="system-proxy-save-btn"
                disabled={proxySaving}
                onClick={() => void handleSaveCustomProxy()}
                className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] px-3 text-[12px] font-medium text-[var(--accent-primary)] hover:bg-[var(--accent-primary)]/15 disabled:opacity-50"
              >
                {proxySaving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                <span>
                  {proxySaved ? t("sys.proxyApplied") : t("sys.proxySave")}
                </span>
              </button>
            </div>
          </div>
        )}
      </SettingSection>
    </div>
  );
};
