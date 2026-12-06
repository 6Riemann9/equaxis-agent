import React, { useEffect, useState } from "react";
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Cloud,
  ExternalLink,
  FolderOpen,
  Globe,
  HardDrive,
  Keyboard,
  Laptop,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Server,
  Terminal,
  Trash2,
  X
} from "lucide-react";
import type {
  ExecutionEnv,
  ExtensionsListData,
  McpConfigData,
  McpServerEntry,
  ProxyMode,
  StorageStatsData,
  UpdateCheckResult,
  UpdateDownloadResult,
  UpdateInstallResult,
  WindowCloseBehavior,
  WorkbenchShortcutActionId
} from "@shared/protocol";
import {
  ALL_WORKBENCH_SHORTCUT_ACTIONS,
  DEFAULT_WORKBENCH_SHORTCUTS,
  findShortcutConflicts,
  formatShortcutForDisplay,
  keyEventToShortcutCombo
} from "@shared/shortcuts";
import { getDesktopClient } from "../../lib/client";
import { selectByLocale, useT } from "../../lib/i18n";
import { useDesktopStore } from "../../store/useDesktopStore";
import { SegmentedControl, SettingRow, SettingSection, ToggleSwitch } from "./SettingsPrimitives";
import { StartupTraceSection } from "./StartupTraceSection";
import { SystemUpdateSection } from "./SystemUpdateSection";
import { VoiceSettingsSection } from "./VoiceSettingsSection";

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${Math.round(bytes)} B`;
}

function keyEventToAccelerator(e: React.KeyboardEvent): string | null {
  const modifierKeys = new Set(["Control", "Shift", "Alt", "Meta"]);
  if (modifierKeys.has(e.key)) return null;
  if (e.key === "Escape") return "__CANCEL__";

  const parts: string[] = [];
  if (e.ctrlKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  if (e.metaKey) parts.push("Super");

  if (parts.length === 0 && !/^F\d{1,2}$/.test(e.key)) {
    return null;
  }

  let keyName = e.key;
  if (keyName === " ") keyName = "Space";
  else if (keyName.length === 1) keyName = keyName.toUpperCase();
  parts.push(keyName);
  return parts.join("+");
}

/* -------------------------------------------------------------------------- */
/* 7. System & Shortcuts Tab                                                  */
/* -------------------------------------------------------------------------- */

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

  const [updateChannel, setUpdateChannel] = useState<"stable" | "beta">("stable");
  const [localUpdateStatus, setLocalUpdateStatus] = useState<UpdateCheckResult | null>(null);
  const [checkingUpdatesLocal, setCheckingUpdatesLocal] = useState(false);
  const [downloadingUpdate, setDownloadingUpdate] = useState(false);
  const [downloadResult, setDownloadResult] = useState<UpdateDownloadResult | null>(null);
  const [installingUpdate, setInstallingUpdate] = useState(false);
  const [installResult, setInstallResult] = useState<UpdateInstallResult | null>(null);

  const effectiveUpdateStatus = localUpdateStatus ?? storeUpdateStatus;
  const isCheckingUpdates = checkingUpdatesLocal || storeCheckingUpdates;

  const [manageStorage, setManageStorage] = useState(false);
  const [storage, setStorage] = useState<StorageStatsData | null>(null);
  const [loadingStorage, setLoadingStorage] = useState(false);

  const [proxyModeDraft, setProxyModeDraft] = useState<ProxyMode>(settings.system.proxyMode);
  const [proxyUrlDraft, setProxyUrlDraft] = useState(settings.system.proxyUrl);
  const [proxyBypassDraft, setProxyBypassDraft] = useState(settings.system.proxyBypassRules);
  const [proxySaving, setProxySaving] = useState(false);
  const [proxyError, setProxyError] = useState<string | null>(null);
  const [proxySaved, setProxySaved] = useState(false);

  useEffect(() => {
    setProxyModeDraft(settings.system.proxyMode);
    setProxyUrlDraft(settings.system.proxyUrl);
    setProxyBypassDraft(settings.system.proxyBypassRules);
  }, [
    settings.system.proxyMode,
    settings.system.proxyUrl,
    settings.system.proxyBypassRules
  ]);

  const fetchStorage = async () => {
    if (!cwd) return;
    setLoadingStorage(true);
    try {
      const res = await api.storageStats({ cwd });
      setStorage(res);
    } catch {
      // ignore
    } finally {
      setLoadingStorage(false);
    }
  };

  useEffect(() => {
    void fetchStorage();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cwd]);

  const handleClearStorage = async (target: "logs" | "cache") => {
    if (!cwd || loadingStorage) return;
    setLoadingStorage(true);
    try {
      const res = await api.storageClearCache({ cwd, target });
      setStorage(res);
    } finally {
      setLoadingStorage(false);
    }
  };

  const handleProxyModeChange = async (mode: ProxyMode) => {
    setProxyModeDraft(mode);
    setProxyError(null);
    setProxySaved(false);
    if (mode !== "custom") {
      try {
        await updateSettings({ system: { proxyMode: mode } });
      } catch (err) {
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
      setTimeout(() => setProxySaved(false), 2000);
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
      <SettingSection title={t("sys.sectionTitle")}>
        <SettingRow
          title={t("sys.appVersion")}
          description={
            <span className="font-mono text-[11px] text-[var(--text-muted)]">
              Pi {bootstrap?.piVersion ?? "—"} · Rust Native{" "}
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
            Boolean(settings.system.hubDaemonManaged)
              ? t("sys.detachOnQuitDescOn")
              : t("sys.detachOnQuitDescOff")
          }
          control={
            <ToggleSwitch
              checked={settings.system.detachOnQuit !== false}
              label={t("sys.detachOnQuit")}
              onChange={(detachOnQuit) => void updateSettings({ system: { detachOnQuit } })}
            />
          }
        />

        <SettingRow
          title={t("sys.storage")}
          description={storage ? `${formatBytes(storage.totalBytes)} · ${storage.dataDir}` : undefined}
          control={
            <button
              type="button"
              onClick={() => {
                const next = !manageStorage;
                setManageStorage(next);
                if (next) void fetchStorage();
              }}
              className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]"
            >
              {manageStorage ? t("sys.hide") : t("sys.manage")}
            </button>
          }
        />

        {manageStorage && storage && (
          <div className="space-y-3 bg-[var(--bg-canvas)]/40 px-4 py-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-[12px] font-medium text-[var(--text-secondary)]">
                <HardDrive className="h-4 w-4 text-[var(--accent-primary)]" />
                <span>
                  {t("sys.total")}: {formatBytes(storage.totalBytes)}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={loadingStorage}
                  onClick={() => void handleClearStorage("logs")}
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] text-[var(--text-secondary)] hover:border-[var(--status-warn)] hover:text-[var(--text-primary)]"
                >
                  <Trash2 className="h-3 w-3" />
                  <span>{t("sys.clearLogs")}</span>
                </button>
                <button
                  type="button"
                  disabled={loadingStorage}
                  onClick={() => void handleClearStorage("cache")}
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] text-[var(--text-secondary)] hover:border-[var(--status-warn)] hover:text-[var(--text-primary)]"
                >
                  <Trash2 className="h-3 w-3" />
                  <span>{t("sys.clearCache")}</span>
                </button>
              </div>
            </div>

            <div className="space-y-1.5">
              {storage.buckets.map((bucket) => (
                <div
                  key={bucket.id}
                  className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-[11.5px]"
                >
                  <div className="min-w-0 flex-1">
                    <div className="font-medium text-[var(--text-primary)]">{bucket.label}</div>
                    <div className="truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                      {bucket.path} · {bucket.files} files
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <span className="tabular-nums font-mono text-[var(--text-secondary)]">
                      {formatBytes(bucket.bytes)}
                    </span>
                    {api.isElectron && typeof api.openPath === "function" && (
                      <button
                        type="button"
                        onClick={() => void api.openPath?.(bucket.path)}
                        title={t("sys.openFolder")}
                        aria-label={t("sys.openFolder")}
                        className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        <FolderOpen className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </SettingSection>

      <SettingSection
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

        {proxyModeDraft === "custom" && (
          <div className="space-y-3 bg-[var(--bg-canvas)]/40 px-4 py-3.5">
            {proxyError && (
              <div className="rounded-lg border border-[var(--status-danger)]/40 bg-[var(--status-danger)]/10 px-3 py-2 text-[12px] text-[var(--status-danger)]">
                {proxyError}
              </div>
            )}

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

      <VoiceSettingsSection />
    </div>
  );
};

/* -------------------------------------------------------------------------- */
/* 7b. Shortcuts Tab                                                          */
/* -------------------------------------------------------------------------- */

export const ShortcutsTab: React.FC = () => {
  const settings = useDesktopStore((s) => s.settings);
  const updateSettings = useDesktopStore((s) => s.updateSettings);
  const setSettingsOpen = useDesktopStore((s) => s.setSettingsOpen);
  const setShortcutCheatsheetOpen = useDesktopStore((s) => s.setShortcutCheatsheetOpen);

  const locale = settings.appearance.locale;
  const t = useT(locale);
  const [recordingShortcut, setRecordingShortcut] = useState(false);
  const [recordingActionId, setRecordingActionId] = useState<WorkbenchShortcutActionId | null>(null);
  const [recorderHint, setRecorderHint] = useState<string | null>(null);

  const conflicts = findShortcutConflicts(settings.shortcuts);
  const conflictEntries = Object.entries(conflicts);
  const actionLabelById = new Map(
    ALL_WORKBENCH_SHORTCUT_ACTIONS.map((a) => [a.id, selectByLocale(t.locale, a.labelZh, a.labelEn)])
  );
  const conflictingActionSet = new Set<WorkbenchShortcutActionId>(
    conflictEntries.flatMap(([, ids]) => ids)
  );

  const builtinLocalShortcuts: Array<{ keys: string; desc: string }> = [
    {
      keys: (formatShortcutForDisplay("Mod+Alt+1") || "Ctrl+Alt+1").replace(/1$/, "1–9"),
      desc: t("shortcuts.builtin.quickSwitch")
    },
    { keys: formatShortcutForDisplay("Mod+S") || "Ctrl+S", desc: t("shortcuts.builtin.saveFile") },
    { keys: formatShortcutForDisplay("Mod+U") || "Ctrl+U", desc: t("shortcuts.builtin.attachFile") },
    { keys: `${formatShortcutForDisplay("Mod") === "⌘" ? "⌘" : "Ctrl"}+Click`, desc: t("shortcuts.builtin.splitCompare") },
    { keys: "Enter / Shift+Enter", desc: t("shortcuts.builtin.sendMessage") }
  ];

  return (
    <div className="space-y-6">
      <SettingSection
        title={t("shortcuts.globalTrigger")}
        description={t("shortcuts.globalTriggerDesc")}
      >
        <SettingRow
          title={t("shortcuts.quickEntry")}
          control={
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                data-shortcut-recorder={recordingShortcut ? "true" : undefined}
                onClick={() => {
                  setRecordingActionId(null);
                  setRecorderHint(null);
                  setRecordingShortcut(true);
                }}
                onBlur={() => setRecordingShortcut(false)}
                onKeyDown={(e) => {
                  if (!recordingShortcut) return;
                  e.preventDefault();
                  e.stopPropagation();
                  const combo = keyEventToAccelerator(e);
                  if (!combo) return;
                  setRecordingShortcut(false);
                  if (combo !== "__CANCEL__") {
                    void updateSettings({ system: { quickEntryShortcut: combo } });
                  }
                }}
                className={`flex h-8 min-w-[152px] items-center justify-center rounded-lg border px-3 font-mono text-[12px] transition-colors ${
                  recordingShortcut
                    ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                    : "border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:border-[var(--accent-primary)]/60"
                }`}
              >
                {recordingShortcut
                  ? t("shortcuts.pressShortcut")
                  : settings.system.quickEntryShortcut || t("shortcuts.recordShortcut")}
              </button>
              {settings.system.quickEntryShortcut && (
                <button
                  type="button"
                  title={t("shortcuts.clearShortcut")}
                  aria-label={t("shortcuts.clearShortcut")}
                  onClick={() => void updateSettings({ system: { quickEntryShortcut: "" } })}
                  className="flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          }
        />
      </SettingSection>

      <SettingSection
        title={t("shortcuts.workbenchTitle")}
        description={t("shortcuts.workbenchDesc")}
        action={
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="shortcuts-open-cheatsheet-btn"
              onClick={() => {
                setSettingsOpen(false);
                setShortcutCheatsheetOpen(true);
              }}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--accent-primary)]/45 bg-[var(--accent-soft)] px-2.5 text-[11.5px] font-medium text-[var(--accent-primary)] hover:bg-[var(--accent-primary)]/15"
            >
              <Keyboard className="h-3.5 w-3.5" />
              <span>{t("shortcuts.openCheatsheet")}</span>
            </button>
            <button
              type="button"
              data-testid="shortcuts-reset-all-btn"
              onClick={() => {
                setRecordingActionId(null);
                setRecorderHint(null);
                void updateSettings({ shortcuts: { ...DEFAULT_WORKBENCH_SHORTCUTS } });
              }}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 text-[11.5px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>{t("shortcuts.resetAll")}</span>
            </button>
          </div>
        }
      >
        {conflictEntries.length > 0 && (
          <div
            data-testid="shortcuts-conflict-banner"
            className="flex items-start gap-2 bg-[var(--status-warn-soft)] px-4 py-2.5 text-[12px] text-[var(--status-warn)]"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="space-y-0.5">
              <div className="font-medium">
                {t("shortcuts.conflictDetected")}
              </div>
              {conflictEntries.map(([combo, ids]) => (
                <div key={combo} className="text-[11.5px]">
                  <span className="font-mono font-semibold">
                    {formatShortcutForDisplay(combo)}
                  </span>{" "}
                  → {ids.map((id) => actionLabelById.get(id) ?? id).join(" / ")}
                </div>
              ))}
            </div>
          </div>
        )}

        {recorderHint && (
          <div className="bg-[var(--bg-canvas)]/50 px-4 py-2 text-[11.5px] text-[var(--status-warn)]">
            {recorderHint}
          </div>
        )}

        {ALL_WORKBENCH_SHORTCUT_ACTIONS.map((action) => {
          const isRecording = recordingActionId === action.id;
          const combo = settings.shortcuts[action.id] ?? "";
          const display = formatShortcutForDisplay(combo);
          const isCustom = combo !== action.defaultCombo;
          const hasConflict = conflictingActionSet.has(action.id);

          return (
            <div
              key={action.id}
              className={`flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 text-[12px] ${
                hasConflict ? "bg-[var(--status-warn-soft)]/50" : ""
              }`}
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 font-medium text-[var(--text-primary)]">
                  <span>{selectByLocale(t.locale, action.labelZh, action.labelEn)}</span>
                  {hasConflict && (
                    <span className="rounded bg-[var(--status-warn-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--status-warn)]">
                      {t("shortcuts.conflictBadge")}
                    </span>
                  )}
                </div>
                <div className="text-[11px] text-[var(--text-secondary)]">
                  {selectByLocale(t.locale, action.descZh, action.descEn)}
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  data-testid={`shortcut-record-${action.id}`}
                  data-shortcut-recorder={isRecording ? "true" : undefined}
                  onClick={() => {
                    setRecordingShortcut(false);
                    setRecorderHint(null);
                    setRecordingActionId(action.id);
                  }}
                  onBlur={() => {
                    if (isRecording) {
                      setRecordingActionId(null);
                      setRecorderHint(null);
                    }
                  }}
                  onKeyDown={(e) => {
                    if (!isRecording) return;
                    e.preventDefault();
                    e.stopPropagation();
                    const recorded = keyEventToShortcutCombo(e);
                    if (recorded === "__CANCEL__") {
                      setRecordingActionId(null);
                      setRecorderHint(null);
                      return;
                    }
                    if (!recorded) {
                      if (
                        e.key !== "Control" &&
                        e.key !== "Shift" &&
                        e.key !== "Alt" &&
                        e.key !== "Meta"
                      ) {
                        setRecorderHint(t("shortcuts.invalidComboHint"));
                      }
                      return;
                    }
                    setRecordingActionId(null);
                    setRecorderHint(null);
                    void updateSettings({ shortcuts: { [action.id]: recorded } });
                  }}
                  className={`flex h-8 min-w-[126px] items-center justify-center rounded-lg border px-2.5 font-mono text-[11.5px] transition-colors ${
                    isRecording
                      ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                      : hasConflict
                        ? "border-[var(--status-warn)]/60 bg-[var(--bg-surface)] text-[var(--status-warn)]"
                        : "border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--accent-primary)] hover:border-[var(--accent-primary)]/70"
                  }`}
                >
                  {isRecording
                    ? t("shortcuts.pressNewKeys")
                    : display || t("shortcuts.unbound")}
                </button>

                {combo && (
                  <button
                    type="button"
                    data-testid={`shortcut-clear-${action.id}`}
                    title={t("shortcuts.unbindShortcut")}
                    aria-label={t("shortcuts.unbindShortcut")}
                    onClick={() => {
                      setRecordingActionId(null);
                      void updateSettings({ shortcuts: { [action.id]: "" } });
                    }}
                    className="flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}

                {isCustom && (
                  <button
                    type="button"
                    data-testid={`shortcut-reset-${action.id}`}
                    title={t("shortcuts.resetToDefault", { combo: formatShortcutForDisplay(action.defaultCombo) })}
                    aria-label={t("shortcuts.resetToDefault", { combo: formatShortcutForDisplay(action.defaultCombo) })}
                    onClick={() => {
                      setRecordingActionId(null);
                      void updateSettings({
                        shortcuts: { [action.id]: action.defaultCombo }
                      });
                    }}
                    className="flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)] hover:border-[var(--accent-primary)] hover:text-[var(--text-primary)]"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </SettingSection>

      <SettingSection title={t("shortcuts.builtinTitle")}>
        {builtinLocalShortcuts.map((item) => (
          <div
            key={item.keys}
            className="flex items-center justify-between gap-4 px-4 py-2.5 text-[12px]"
          >
            <span className="text-[var(--text-primary)]">{item.desc}</span>
            <kbd className="shrink-0 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-secondary)]">
              {item.keys}
            </kbd>
          </div>
        ))}
      </SettingSection>
    </div>
  );
};

/* -------------------------------------------------------------------------- */
/* 8. SSH Remote Tab                                                          */
/* -------------------------------------------------------------------------- */

export const SshRemoteTab: React.FC = () => {
  const locale = useDesktopStore((s) => s.locale);
  const sshHosts = useDesktopStore((s) => s.sshHosts);
  const selectedSshHost = useDesktopStore((s) => s.selectedSshHost);
  const executionEnv = useDesktopStore((s) => s.executionEnv);
  const refreshSshHosts = useDesktopStore((s) => s.refreshSshHosts);
  const setExecutionEnv = useDesktopStore((s) => s.setExecutionEnv);
  const setSelectedSshHost = useDesktopStore((s) => s.setSelectedSshHost);
  const setSettingsOpen = useDesktopStore((s) => s.setSettingsOpen);

  const t = useT(locale);
  const [refreshingSsh, setRefreshingSsh] = useState(false);

  return (
    <div className="space-y-6">
      <SettingSection title={t("ssh.execEnvTitle")}>
        <SettingRow
          title={t("ssh.activeTarget")}
          control={
            <SegmentedControl<ExecutionEnv>
              value={executionEnv}
              onChange={(env) => setExecutionEnv(env)}
              options={[
                {
                  value: "local",
                  label: (
                    <span className="inline-flex items-center gap-1">
                      <Laptop className="h-3.5 w-3.5" />
                      <span>Local</span>
                    </span>
                  )
                },
                {
                  value: "cloud",
                  label: (
                    <span className="inline-flex items-center gap-1">
                      <Cloud className="h-3.5 w-3.5" />
                      <span>Cloud</span>
                    </span>
                  )
                },
                {
                  value: "ssh",
                  label: (
                    <span className="inline-flex items-center gap-1">
                      <Server className="h-3.5 w-3.5" />
                      <span>SSH</span>
                    </span>
                  )
                }
              ]}
            />
          }
        />
      </SettingSection>

      <section className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <p className="text-[12px] text-[var(--text-secondary)]">
            {t("settingsSshIntro")}
          </p>
          <button
            type="button"
            disabled={refreshingSsh}
            onClick={async () => {
              setRefreshingSsh(true);
              try {
                await refreshSshHosts();
              } finally {
                setRefreshingSsh(false);
              }
            }}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--text-primary)] hover:border-[var(--border-strong)]"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshingSsh ? "animate-spin" : ""}`} />
            <span>{t("settingsSshRefresh")}</span>
          </button>
        </div>

        {sshHosts.length === 0 ? (
          <div className="rounded-xl border border-dashed border-[var(--border-subtle)] px-4 py-10 text-center text-[12px] text-[var(--text-muted)]">
            {t("settingsSshEmpty")}
          </div>
        ) : (
          <div className="space-y-2">
            {sshHosts.map((host) => {
              const active = executionEnv === "ssh" && selectedSshHost === host.alias;
              const endpoint = [
                host.user ? `${host.user}@` : "",
                host.hostName ?? host.alias,
                host.port ? `:${host.port}` : ""
              ].join("");
              return (
                <div
                  key={host.alias}
                  className={`flex items-center justify-between rounded-xl px-3.5 py-2.5 transition-all ${
                    active
                      ? "bg-[var(--bg-active)] ring-1.5 ring-[var(--accent-primary)]"
                      : "bg-[var(--bg-surface)]/80 ring-1 ring-[var(--border-subtle)]/75"
                  }`}
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <Server className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                      <span className="font-mono text-[12.5px] font-semibold text-[var(--text-primary)]">
                        {host.alias}
                      </span>
                    </div>
                    <div className="mt-0.5 pl-5 font-mono text-[11px] text-[var(--text-muted)]">
                      {endpoint}
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => {
                      setExecutionEnv("ssh");
                      setSelectedSshHost(host.alias);
                      setSettingsOpen(false);
                    }}
                    className={`rounded-lg px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                      active
                        ? "bg-[var(--accent-primary)] text-[var(--accent-ink)]"
                        : "border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {active ? t("ssh.active") : t("ssh.select")}
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
};

/* -------------------------------------------------------------------------- */
/* 9. Developer Tab (Local MCP Servers + Runtime Profile & Diagnostics)       */
/* -------------------------------------------------------------------------- */

export const DeveloperTab: React.FC = () => {
  const cwd = useDesktopStore((s) => s.cwd);
  const locale = useDesktopStore((s) => s.settings.appearance.locale);
  const harnessSnapshot = useDesktopStore((s) => s.harnessSnapshot);
  const refreshGovernance = useDesktopStore((s) => s.refreshGovernance);
  const t = useT(locale);
  const api = getDesktopClient();

  const [mcpData, setMcpData] = useState<McpConfigData | null>(null);
  const [extData, setExtData] = useState<ExtensionsListData | null>(null);
  const [addingServer, setAddingServer] = useState(false);
  const [editingJsonOpen, setEditingJsonOpen] = useState(false);
  const [rawJsonDraft, setRawJsonDraft] = useState("");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [mcpSavedNotice, setMcpSavedNotice] = useState<string | null>(null);
  const [extSavedNotice, setExtSavedNotice] = useState<string | null>(null);

  const nextMessageNotice = t("dev.nextMessageNotice");

  // Add MCP server form state
  const [newName, setNewName] = useState("");
  const [newTransport, setNewTransport] = useState<"stdio" | "http">("stdio");
  const [newCommand, setNewCommand] = useState("");
  const [newArgs, setNewArgs] = useState("");
  const [newUrl, setNewUrl] = useState("");

  const loadDevData = async () => {
    if (!cwd) return;
    const [mcp, ext] = await Promise.all([
      api.mcpServersGet({ cwd }).catch(() => null),
      api.extensionsList({ cwd }).catch(() => null)
    ]);
    if (mcp) setMcpData(mcp);
    if (ext) setExtData(ext);
  };

  useEffect(() => {
    void loadDevData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cwd]);

  useEffect(() => {
    if (!mcpSavedNotice) return;
    const timer = setTimeout(() => setMcpSavedNotice(null), 4500);
    return () => clearTimeout(timer);
  }, [mcpSavedNotice]);

  useEffect(() => {
    if (!extSavedNotice) return;
    const timer = setTimeout(() => setExtSavedNotice(null), 4500);
    return () => clearTimeout(timer);
  }, [extSavedNotice]);

  const userServers = (mcpData?.servers ?? []).filter((s) => s.scope === "user");
  const projectServers = (mcpData?.servers ?? []).filter((s) => s.scope === "project");

  const saveUserServers = async (nextUserServers: McpServerEntry[]) => {
    if (!cwd) return;
    setErrorMsg(null);
    setMcpSavedNotice(null);
    try {
      const saved = await api.mcpServersSave({ cwd, servers: nextUserServers });
      setMcpData(saved);
      setMcpSavedNotice(nextMessageNotice);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleAddServer = async (e: React.FormEvent) => {
    e.preventDefault();
    const argsList = newArgs
      .split(/\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const entry: McpServerEntry =
      newTransport === "http"
        ? {
            name: newName.trim(),
            transport: "http",
            url: newUrl.trim(),
            enabled: true,
            scope: "user"
          }
        : {
            name: newName.trim(),
            transport: "stdio",
            command: newCommand.trim(),
            ...(argsList.length > 0 ? { args: argsList } : {}),
            enabled: true,
            scope: "user"
          };

    try {
      setErrorMsg(null);
      setMcpSavedNotice(null);
      const saved = await api.mcpServersSave({ cwd, servers: [...userServers, entry] });
      setMcpData(saved);
      setMcpSavedNotice(nextMessageNotice);
      setAddingServer(false);
      setNewName("");
      setNewCommand("");
      setNewArgs("");
      setNewUrl("");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const openJsonEditor = () => {
    const mapObj: Record<string, Record<string, unknown>> = {};
    for (const s of userServers) {
      mapObj[s.name] = {
        ...(s.transport === "http"
          ? { url: s.url }
          : { command: s.command, ...(s.args ? { args: s.args } : {}) }),
        ...(s.env ? { env: s.env } : {}),
        ...(s.enabled ? {} : { disabled: true })
      };
    }
    setRawJsonDraft(JSON.stringify({ version: 1, mcpServers: mapObj }, null, 2));
    setErrorMsg(null);
    setEditingJsonOpen(true);
  };

  const handleSaveRawJson = async () => {
    if (!cwd) return;
    setErrorMsg(null);
    setMcpSavedNotice(null);
    try {
      const saved = await api.mcpServersSave({
        cwd,
        servers: [],
        rawJson: rawJsonDraft
      });
      setMcpData(saved);
      setMcpSavedNotice(nextMessageNotice);
      setEditingJsonOpen(false);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleChangeProfile = async (profile: ExtensionsListData["profile"]) => {
    if (!cwd) return;
    setErrorMsg(null);
    setExtSavedNotice(null);
    try {
      const updated = await api.extensionsUpdate({ cwd, profile });
      setExtData(updated);
      setExtSavedNotice(nextMessageNotice);
      await refreshGovernance(cwd);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const doctorChecks = harnessSnapshot?.doctor?.checks ?? [];
  const doctorPassed = doctorChecks.filter((c) => c.ok).length;

  return (
    <div className="space-y-6">
      {errorMsg && (
        <div className="rounded-xl border border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] px-3.5 py-2 text-[12px] text-[var(--status-danger)]">
          {errorMsg}
        </div>
      )}

      {/* Local MCP Servers */}
      <section className="space-y-3">
        {mcpSavedNotice && (
          <div
            data-testid="developer-mcp-saved-notice"
            className="flex items-center gap-2 rounded-xl border border-[var(--status-ok)]/40 bg-[var(--status-ok-soft)] px-3.5 py-2 text-[12px] text-[var(--status-ok)]"
          >
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
            <span>{mcpSavedNotice}</span>
          </div>
        )}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-[13.5px] font-semibold text-[var(--text-primary)]">
            Local MCP servers
          </h3>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setAddingServer((v) => !v)}
              className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-primary)] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)]"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{t("dev.addServer")}</span>
            </button>
            <button
              type="button"
              onClick={openJsonEditor}
              className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]"
            >
              {t("dev.editConfigJson")}
            </button>
            <button
              type="button"
              onClick={() =>
                void api.openExternal?.("https://modelcontextprotocol.io/docs/getting-started/intro")
              }
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              <span>Developer docs</span>
              <ExternalLink className="h-3 w-3" />
            </button>
          </div>
        </div>

        {addingServer && (
          <form
            onSubmit={(e) => void handleAddServer(e)}
            className="space-y-3 rounded-xl border border-[var(--accent-primary)]/40 bg-[var(--bg-elevated)] p-4"
          >
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <input
                required
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder={t("dev.serverNamePlaceholder")}
                className="h-8 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
              />
              <SegmentedControl<"stdio" | "http">
                value={newTransport}
                onChange={setNewTransport}
                options={[
                  { value: "stdio", label: "stdio (Command)" },
                  { value: "http", label: "HTTP (URL)" }
                ]}
              />
            </div>

            {newTransport === "stdio" ? (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <input
                  required
                  value={newCommand}
                  onChange={(e) => setNewCommand(e.target.value)}
                  placeholder="Command (e.g. npx)"
                  className="h-8 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                />
                <input
                  value={newArgs}
                  onChange={(e) => setNewArgs(e.target.value)}
                  placeholder="Args (space separated)"
                  className="h-8 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                />
              </div>
            ) : (
              <input
                required
                value={newUrl}
                onChange={(e) => setNewUrl(e.target.value)}
                placeholder="https://mcp.example.com/sse"
                className="h-8 w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
              />
            )}

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setAddingServer(false)}
                className="rounded-lg border border-[var(--border-subtle)] px-3 py-1 text-[11.5px] text-[var(--text-secondary)]"
              >
                {t("dev.cancel")}
              </button>
              <button
                type="submit"
                className="rounded-lg bg-[var(--accent-primary)] px-3 py-1 text-[11.5px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)]"
              >
                {t("dev.saveServer")}
              </button>
            </div>
          </form>
        )}

        {(mcpData?.servers.length ?? 0) === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 px-4 py-10 text-center">
            <Terminal className="mb-2 h-8 w-8 text-[var(--text-muted)]" />
            <div className="text-[12.5px] text-[var(--text-secondary)]">
              {t("dev.noServers")}
            </div>
            <div className="mt-3 flex items-center gap-2">
              <button
                type="button"
                onClick={openJsonEditor}
                className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]"
              >
                {t("dev.editConfig")}
              </button>
              <button
                type="button"
                onClick={() =>
                  void api.openExternal?.("https://modelcontextprotocol.io/docs/getting-started/intro")
                }
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                <span>Developer docs</span>
                <ExternalLink className="h-3 w-3" />
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-2">
            {userServers.map((srv) => (
              <div
                key={`user-${srv.name}`}
                className="flex items-center justify-between gap-3 rounded-xl bg-[var(--bg-surface)]/82 px-3.5 py-2.5 ring-1 ring-[var(--border-subtle)]/75"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-[12.5px] font-semibold text-[var(--text-primary)]">
                      {srv.name}
                    </span>
                    <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--accent-primary)]">
                      {srv.transport}
                    </span>
                    <span className="rounded border border-[var(--border-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                      user
                    </span>
                  </div>
                  <div className="mt-0.5 truncate font-mono text-[11px] text-[var(--text-muted)]">
                    {srv.transport === "http"
                      ? srv.url
                      : `${srv.command ?? ""} ${(srv.args ?? []).join(" ")}`.trim()}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <ToggleSwitch
                    checked={srv.enabled}
                    label={`Toggle ${srv.name}`}
                    onChange={(enabled) => {
                      const next = userServers.map((item) =>
                        item.name === srv.name ? { ...item, enabled } : item
                      );
                      void saveUserServers(next);
                    }}
                  />
                  <button
                    type="button"
                    title={t("dev.deleteServer")}
                    aria-label={t("dev.deleteServer")}
                    onClick={() =>
                      void saveUserServers(userServers.filter((item) => item.name !== srv.name))
                    }
                    className="rounded p-1.5 text-[var(--text-muted)] hover:bg-[var(--status-danger-soft)] hover:text-[var(--status-danger)]"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            ))}

            {projectServers.map((srv) => (
              <div
                key={`proj-${srv.name}`}
                className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2.5"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-[12.5px] font-semibold text-[var(--text-primary)]">
                      {srv.name}
                    </span>
                    <span className="rounded bg-[var(--status-ok-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--status-ok)]">
                      project (.mcp.json)
                    </span>
                  </div>
                  <div className="mt-0.5 truncate font-mono text-[11px] text-[var(--text-muted)]">
                    {srv.transport === "http"
                      ? srv.url
                      : `${srv.command ?? ""} ${(srv.args ?? []).join(" ")}`.trim()}
                  </div>
                </div>
                <span className="font-mono text-[11px] text-[var(--text-muted)]">read-only</span>
              </div>
            ))}
          </div>
        )}

        {editingJsonOpen && (
          <div className="space-y-2.5 rounded-xl border border-[var(--accent-primary)]/45 bg-[var(--bg-elevated)] p-3.5">
            <div className="flex items-center justify-between text-[12px]">
              <span className="font-mono text-[var(--text-secondary)]">
                {mcpData?.userConfigPath ?? "~/.equaxis/mcp-servers.json"}
              </span>
              <button
                type="button"
                title={t("dev.closeJsonEditor")}
                aria-label={t("dev.closeJsonEditor")}
                onClick={() => setEditingJsonOpen(false)}
                className="text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <textarea
              rows={8}
              value={rawJsonDraft}
              onChange={(e) => setRawJsonDraft(e.target.value)}
              className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-input)] p-2.5 font-mono text-[11.5px] leading-relaxed text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditingJsonOpen(false)}
                className="rounded-lg border border-[var(--border-subtle)] px-3 py-1 text-[11.5px] text-[var(--text-secondary)]"
              >
                {t("dev.cancel")}
              </button>
              <button
                type="button"
                onClick={() => void handleSaveRawJson()}
                className="rounded-lg bg-[var(--accent-primary)] px-3 py-1 text-[11.5px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)]"
              >
                {t("dev.validateAndSave")}
              </button>
            </div>
          </div>
        )}
      </section>

      {/* Equaxis Runtime Profile & Diagnostics */}
      <SettingSection title={t("dev.runtimeSection")}>
        {extSavedNotice && (
          <div
            data-testid="developer-extensions-saved-notice"
            className="flex items-center gap-2 bg-[var(--status-ok-soft)] px-4 py-2 text-[12px] text-[var(--status-ok)]"
          >
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
            <span>{extSavedNotice}</span>
          </div>
        )}
        <SettingRow
          title={t("dev.globalRuntimeProfile")}
          control={
            <SegmentedControl<ExtensionsListData["profile"]>
              value={extData?.profile ?? "standard"}
              onChange={(p) => void handleChangeProfile(p)}
              options={[
                { value: "raw", label: "raw" },
                { value: "minimal", label: "minimal" },
                { value: "standard", label: "standard" },
                { value: "full", label: "full" }
              ]}
            />
          }
        />

        <SettingRow
          icon={<Activity className="h-4 w-4 text-[var(--status-ok)]" />}
          title={t("dev.doctorTitle")}
          description={
            doctorChecks.length > 0
              ? `${doctorPassed}/${doctorChecks.length} checks passing · policy=${harnessSnapshot?.policyRuleVersion ?? "v1"}`
              : t("dev.awaitingSnapshot")
          }
          control={
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void refreshGovernance(cwd)}
                className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                {t("dev.rerun")}
              </button>
              {api.isElectron && typeof api.openPath === "function" && (
                <button
                  type="button"
                  onClick={() => {
                    const dir = mcpData?.userConfigPath
                      ? mcpData.userConfigPath.replace(/[/\\][^/\\]+$/, "")
                      : "";
                    if (dir) void api.openPath?.(dir);
                  }}
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]"
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  <span>~/.equaxis</span>
                </button>
              )}
            </div>
          }
        />
      </SettingSection>
      <StartupTraceSection isZh={locale === "zh"} />
    </div>
  );
};
