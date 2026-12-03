import React, { useEffect, useState } from "react";
import {
  Activity,
  Cloud,
  ExternalLink,
  FolderOpen,
  HardDrive,
  Laptop,
  Plus,
  RefreshCw,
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
  StorageStatsData
} from "@shared/protocol";
import { getDesktopClient } from "../../lib/client";
import { translate } from "../../lib/i18n";
import { useDesktopStore } from "../../store/useDesktopStore";
import {
  SegmentedControl,
  SettingRow,
  SettingSection,
  ToggleSwitch
} from "./SettingsPrimitives";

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

  const locale = settings.appearance.locale;
  const isZh = locale === "zh";
  const engineOk = Boolean(bootstrap?.engineHealth?.ok);
  const api = getDesktopClient();

  const [recordingShortcut, setRecordingShortcut] = useState(false);
  const [manageStorage, setManageStorage] = useState(false);
  const [storage, setStorage] = useState<StorageStatsData | null>(null);
  const [loadingStorage, setLoadingStorage] = useState(false);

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

  const shortcuts: Array<{ keys: string; descZh: string; descEn: string }> = [
    { keys: "Ctrl/Cmd + K", descZh: "打开全局命令面板与 Rust 极速文件搜索", descEn: "Open Command Palette & Rust file search" },
    { keys: "Ctrl/Cmd + B", descZh: "展开 / 收起左侧会话侧栏", descEn: "Toggle session sidebar" },
    { keys: "Shift + Tab", descZh: "循环切换 6 档权限模式", descEn: "Cycle 6-tier permission mode" },
    { keys: "Ctrl/Cmd + `", descZh: "展开 / 关闭集成终端窗格 (Rust ConPTY)", descEn: "Toggle integrated terminal pane" },
    { keys: "Ctrl/Cmd + ;", descZh: "展开 / 关闭独立 Side chat 便签侧聊", descEn: "Toggle independent Side chat pane" },
    { keys: "Ctrl/Cmd + O", descZh: "切换消息详略模式 (Normal / Verbose / Summary)", descEn: "Cycle verbosity (Normal / Verbose / Summary)" },
    { keys: "Ctrl/Cmd + S", descZh: "保存 Files 编辑器当前修改文件", descEn: "Save active file in Files editor" },
    { keys: "Ctrl/Cmd + Click", descZh: "在侧栏点击会话开启并排分屏对比", descEn: "Open session in side-by-side split comparison" },
    { keys: "Enter / Shift+Enter", descZh: "发送消息 / 插入换行", descEn: "Send prompt / Insert newline" }
  ];

  return (
    <div className="space-y-6">
      <SettingSection title={isZh ? "应用与系统集成" : "System"}>
        <SettingRow
          title={isZh ? "桌面端与核心引擎版本" : "Desktop app version"}
          description={
            <span className="font-mono text-[11px] text-[var(--text-muted)]">
              Pi {bootstrap?.piVersion ?? "—"} · Rust Native{" "}
              {engineOk
                ? `${bootstrap?.engineHealth?.version ?? "ready"} (${bootstrap?.engineHealth?.latencyMs?.toFixed(1) ?? "<1"}ms)`
                : translate(locale, "engineUnavailable")}
            </span>
          }
          control={
            <span className="font-mono text-[13px] font-semibold text-[var(--text-primary)]">
              v{bootstrap?.equaxisVersion ?? "0.6.0"}
            </span>
          }
        />

        <SettingRow
          title={isZh ? "开机时自动启动" : "Run on startup"}
          description={
            isZh
              ? "登录操作系统后自动启动 Equaxis Desktop（打包安装版生效）"
              : "Automatically start Equaxis when you log in to your computer (packaged builds)"
          }
          control={
            <ToggleSwitch
              checked={settings.system.runOnStartup}
              label="Run on startup"
              onChange={(runOnStartup) => void updateSettings({ system: { runOnStartup } })}
            />
          }
        />

        <SettingRow
          title={isZh ? "Quick Entry 全局唤起快捷键" : "Quick Entry keyboard shortcut"}
          description={
            isZh
              ? "点击输入框按下新组合键即可实时录制全局窗口唤起热键"
              : "Quickly open Equaxis window from anywhere on this computer"
          }
          control={
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setRecordingShortcut(true)}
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
                  ? isZh
                    ? "请按下组合键..."
                    : "Press shortcut..."
                  : settings.system.quickEntryShortcut || (isZh ? "点击录制快捷键" : "Record shortcut")}
              </button>
              {settings.system.quickEntryShortcut && (
                <button
                  type="button"
                  title={isZh ? "清除快捷键" : "Clear shortcut"}
                  onClick={() => void updateSettings({ system: { quickEntryShortcut: "" } })}
                  className="flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          }
        />

        <SettingRow
          title={isZh ? "保留在系统托盘" : "System tray"}
          description={
            isZh
              ? "开启后关闭主窗口会最小化至系统托盘继续运行定时调度器"
              : "Keep Equaxis running in the system tray when closing the main window"
          }
          control={
            <ToggleSwitch
              checked={settings.system.systemTray}
              label="System tray"
              onChange={(systemTray) => void updateSettings({ system: { systemTray } })}
            />
          }
        />

        <SettingRow
          title={isZh ? "阻止系统空闲休眠" : "Keep computer awake"}
          description={
            isZh
              ? "在应用打开期间始终保持系统唤醒，保障 Scheduled 定时任务如期执行（屏幕可正常息屏）"
              : "Prevent your computer from idle-sleeping while Equaxis is open so scheduled tasks can run"
          }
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
          title={isZh ? "本机存储空间" : "Storage"}
          description={
            storage
              ? `${formatBytes(storage.totalBytes)} · ${storage.dataDir}`
              : isZh
                ? "统计本机 Equaxis 设置、会话记录与遥测日志占用大小"
                : "See how much space Equaxis uses on this computer"
          }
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
              {manageStorage ? (isZh ? "收起" : "Hide") : isZh ? "管理..." : "Manage"}
            </button>
          }
        />

        {manageStorage && storage && (
          <div className="space-y-3 bg-[var(--bg-canvas)]/40 px-4 py-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-[12px] font-medium text-[var(--text-secondary)]">
                <HardDrive className="h-4 w-4 text-[var(--accent-primary)]" />
                <span>
                  {isZh ? "总计" : "Total"}: {formatBytes(storage.totalBytes)}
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
                  <span>{isZh ? "清理日志" : "Clear logs"}</span>
                </button>
                <button
                  type="button"
                  disabled={loadingStorage}
                  onClick={() => void handleClearStorage("cache")}
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] text-[var(--text-secondary)] hover:border-[var(--status-warn)] hover:text-[var(--text-primary)]"
                >
                  <Trash2 className="h-3 w-3" />
                  <span>{isZh ? "清理缓存" : "Clear cache"}</span>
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
                    <button
                      type="button"
                      onClick={() => void api.openPath?.(bucket.path)}
                      title={isZh ? "打开位置" : "Open folder"}
                      className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <FolderOpen className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </SettingSection>

      {/* 完整快捷键速查表（原 Shortcuts 栏功能完整保留） */}
      <SettingSection
        title={isZh ? "工作台快捷键" : "Keyboard shortcuts"}
        description={translate(locale, "settingsShortcutsIntro")}
      >
        {shortcuts.map((item) => (
          <div
            key={item.keys}
            className="flex items-center justify-between gap-4 px-4 py-2.5 text-[12px]"
          >
            <span className="text-[var(--text-primary)]">
              {isZh ? item.descZh : item.descEn}
            </span>
            <kbd className="shrink-0 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[11px] text-[var(--accent-primary)]">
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

  const isZh = locale === "zh";
  const [refreshingSsh, setRefreshingSsh] = useState(false);

  return (
    <div className="space-y-6">
      <SettingSection
        title={isZh ? "默认执行环境" : "Execution environment"}
        description={
          isZh
            ? "选择 Agent 工具链在本地宿主机、云端沙箱还是远端 SSH 主机运行"
            : "Choose where Agent commands and tools execute for active sessions"
        }
      >
        <SettingRow
          title={isZh ? "当前执行目标" : "Active execution target"}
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
            {translate(locale, "settingsSshIntro")}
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
            <span>{translate(locale, "settingsSshRefresh")}</span>
          </button>
        </div>

        {sshHosts.length === 0 ? (
          <div className="rounded-xl border border-dashed border-[var(--border-subtle)] px-4 py-10 text-center text-[12px] text-[var(--text-muted)]">
            {translate(locale, "settingsSshEmpty")}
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
                  className={`flex items-center justify-between rounded-xl border px-3.5 py-2.5 ${
                    active
                      ? "border-[var(--accent-primary)] bg-[var(--bg-active)]"
                      : "border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70"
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
                        ? "bg-[var(--accent-primary)] text-white"
                        : "border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {active ? (isZh ? "当前使用" : "Active") : isZh ? "切换使用" : "Select"}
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
  const isZh = locale === "zh";
  const api = getDesktopClient();

  const [mcpData, setMcpData] = useState<McpConfigData | null>(null);
  const [extData, setExtData] = useState<ExtensionsListData | null>(null);
  const [addingServer, setAddingServer] = useState(false);
  const [editingJsonOpen, setEditingJsonOpen] = useState(false);
  const [rawJsonDraft, setRawJsonDraft] = useState("");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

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

  const userServers = (mcpData?.servers ?? []).filter((s) => s.scope === "user");
  const projectServers = (mcpData?.servers ?? []).filter((s) => s.scope === "project");

  const saveUserServers = async (nextUserServers: McpServerEntry[]) => {
    if (!cwd) return;
    setErrorMsg(null);
    try {
      const saved = await api.mcpServersSave({ cwd, servers: nextUserServers });
      setMcpData(saved);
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
      const saved = await api.mcpServersSave({ cwd, servers: [...userServers, entry] });
      setMcpData(saved);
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
    try {
      const saved = await api.mcpServersSave({
        cwd,
        servers: [],
        rawJson: rawJsonDraft
      });
      setMcpData(saved);
      setEditingJsonOpen(false);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleChangeProfile = async (profile: ExtensionsListData["profile"]) => {
    if (!cwd) return;
    setErrorMsg(null);
    try {
      const updated = await api.extensionsUpdate({ cwd, profile });
      setExtData(updated);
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
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-[13.5px] font-semibold text-[var(--text-primary)]">
              Local MCP servers
            </h3>
            <p className="mt-0.5 text-[11.5px] text-[var(--text-secondary)]">
              {isZh
                ? "添加并管理本机 stdio / HTTP MCP 服务，持久化至 ~/.equaxis/mcp-servers.json。"
                : "Add and manage MCP servers configured locally on this machine."}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setAddingServer((v) => !v)}
              className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-primary)] px-2.5 py-1.5 text-[11.5px] font-medium text-white hover:bg-[var(--accent-hover)]"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{isZh ? "新增服务" : "Add server"}</span>
            </button>
            <button
              type="button"
              onClick={openJsonEditor}
              className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]"
            >
              {isZh ? "编辑配置 JSON" : "Edit config"}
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
                placeholder={isZh ? "服务器名称 (如 github)" : "Server name (e.g. github)"}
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
                {isZh ? "取消" : "Cancel"}
              </button>
              <button
                type="submit"
                className="rounded-lg bg-[var(--accent-primary)] px-3 py-1 text-[11.5px] font-medium text-white hover:bg-[var(--accent-hover)]"
              >
                {isZh ? "添加并保存" : "Save server"}
              </button>
            </div>
          </form>
        )}

        {(mcpData?.servers.length ?? 0) === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 px-4 py-10 text-center">
            <Terminal className="mb-2 h-8 w-8 text-[var(--text-muted)]" />
            <div className="text-[12.5px] text-[var(--text-secondary)]">
              {isZh ? "暂未添加本地 MCP 服务器" : "No servers added"}
            </div>
            <div className="mt-3 flex items-center gap-2">
              <button
                type="button"
                onClick={openJsonEditor}
                className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]"
              >
                {isZh ? "编辑配置" : "Edit config"}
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
                className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 px-3.5 py-2.5"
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
                    title={isZh ? "删除" : "Delete"}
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
                {isZh ? "取消" : "Cancel"}
              </button>
              <button
                type="button"
                onClick={() => void handleSaveRawJson()}
                className="rounded-lg bg-[var(--accent-primary)] px-3 py-1 text-[11.5px] font-medium text-white hover:bg-[var(--accent-hover)]"
              >
                {isZh ? "校验并保存" : "Validate & Save"}
              </button>
            </div>
          </div>
        )}
      </section>

      {/* Equaxis Runtime Profile & Diagnostics */}
      <SettingSection title={isZh ? "Equaxis 运行时与诊断" : "Equaxis runtime & diagnostics"}>
        <SettingRow
          title={isZh ? "全局 Runtime Profile" : "Global Runtime Profile"}
          description={
            isZh
              ? "写入 ~/.equaxis/config.json；决定默认加载的 Equaxis 工程扩展集合"
              : "Written to ~/.equaxis/config.json; selects active Equaxis extension tier"
          }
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
          title={isZh ? "Equaxis Doctor 运行时体检" : "Equaxis Doctor Diagnostics"}
          description={
            doctorChecks.length > 0
              ? `${doctorPassed}/${doctorChecks.length} checks passing · policy=${harnessSnapshot?.policyRuleVersion ?? "v1"}`
              : isZh
                ? "等待运行时加载体检快照"
                : "Awaiting runtime health snapshot"
          }
          control={
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void refreshGovernance(cwd)}
                className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                {isZh ? "复检" : "Re-run"}
              </button>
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
            </div>
          }
        />
      </SettingSection>
    </div>
  );
};
