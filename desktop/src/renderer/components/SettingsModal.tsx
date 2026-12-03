import React, { useEffect, useState } from "react";
import {
  Check,
  Keyboard,
  Lock,
  Moon,
  RefreshCw,
  Server,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  Sun,
  X
} from "lucide-react";
import { PERMISSION_MODES, type PermissionMode, type VerbosityMode } from "@shared/protocol";
import { translate } from "../lib/i18n";
import { useDesktopStore } from "../store/useDesktopStore";

type SettingsTab = "general" | "permissions" | "ssh" | "shortcuts";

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

export const SettingsModal: React.FC = () => {
  const open = useDesktopStore((s) => s.settingsOpen);
  const setOpen = useDesktopStore((s) => s.setSettingsOpen);
  const locale = useDesktopStore((s) => s.locale);
  const theme = useDesktopStore((s) => s.theme);
  const verbosity = useDesktopStore((s) => s.verbosity);
  const bootstrap = useDesktopStore((s) => s.bootstrap);
  const permissionMode = useDesktopStore((s) => s.permissionMode);
  const sshHosts = useDesktopStore((s) => s.sshHosts);
  const selectedSshHost = useDesktopStore((s) => s.selectedSshHost);
  const executionEnv = useDesktopStore((s) => s.executionEnv);

  const setTheme = useDesktopStore((s) => s.setTheme);
  const setLocale = useDesktopStore((s) => s.setLocale);
  const setVerbosity = useDesktopStore((s) => s.setVerbosity);
  const setPermissionMode = useDesktopStore((s) => s.setPermissionMode);
  const refreshSshHosts = useDesktopStore((s) => s.refreshSshHosts);
  const setExecutionEnv = useDesktopStore((s) => s.setExecutionEnv);
  const setSelectedSshHost = useDesktopStore((s) => s.setSelectedSshHost);

  const [activeTab, setActiveTab] = useState<SettingsTab>("general");
  const [refreshingSsh, setRefreshingSsh] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, setOpen]);

  if (!open) return null;

  const sandboxed = Boolean(bootstrap?.sandboxed);
  const engineOk = Boolean(bootstrap?.engineHealth?.ok);

  const tabs: Array<{ id: SettingsTab; label: string; icon: React.ReactNode }> = [
    {
      id: "general",
      label: translate(locale, "settingsTabGeneral"),
      icon: <Sliders className="h-3.5 w-3.5" />
    },
    {
      id: "permissions",
      label: translate(locale, "settingsTabPermissions"),
      icon: <Shield className="h-3.5 w-3.5" />
    },
    {
      id: "ssh",
      label: translate(locale, "settingsTabSsh"),
      icon: <Server className="h-3.5 w-3.5" />
    },
    {
      id: "shortcuts",
      label: translate(locale, "settingsTabShortcuts"),
      icon: <Keyboard className="h-3.5 w-3.5" />
    }
  ];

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

  const verbosityOptions: Array<{ id: VerbosityMode; labelKey: "verbosityNormal" | "verbosityVerbose" | "verbositySummary" }> = [
    { id: "normal", labelKey: "verbosityNormal" },
    { id: "verbose", labelKey: "verbosityVerbose" },
    { id: "summary", labelKey: "verbositySummary" }
  ];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) setOpen(false);
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={translate(locale, "settingsTitle")}
        className="flex h-[560px] max-h-[86vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)]"
        style={{ boxShadow: "var(--shadow-popover)" }}
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-5 py-3.5">
          <div>
            <h2 className="font-serif-claude text-[17px] font-semibold text-[var(--text-primary)]">
              {translate(locale, "settingsTitle")}
            </h2>
            <p className="text-[11.5px] text-[var(--text-muted)]">
              {translate(locale, "settingsSubtitle")}
            </p>
          </div>
          <button
            type="button"
            onClick={() => setOpen(false)}
            aria-label={translate(locale, "settingsClose")}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body: Left Tabs + Right Panel */}
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <nav className="w-48 shrink-0 space-y-1 border-r border-[var(--border-subtle)] bg-[var(--bg-sidebar)] p-2.5">
            {tabs.map((tab) => {
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveTab(tab.id)}
                  className={`flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-[12.5px] transition-colors ${
                    active
                      ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                      : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <span className={active ? "text-[var(--accent-primary)]" : "text-[var(--text-muted)]"}>
                    {tab.icon}
                  </span>
                  <span className="truncate">{tab.label}</span>
                </button>
              );
            })}
          </nav>

          <div className="min-h-0 flex-1 overflow-y-auto p-5">
            {activeTab === "general" && (
              <div className="space-y-6">
                {/* Appearance */}
                <section className="space-y-2.5">
                  <h3 className="text-[12px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                    {translate(locale, "settingsAppearance")}
                  </h3>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <button
                      type="button"
                      onClick={() => setTheme("dark")}
                      className={`flex items-start gap-3 rounded-xl border p-3.5 text-left transition-colors ${
                        theme === "dark"
                          ? "border-[var(--accent-primary)] bg-[var(--bg-active)]"
                          : "border-[var(--border-subtle)] bg-[var(--bg-elevated)] hover:border-[var(--border-strong)]"
                      }`}
                    >
                      <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-white/10 bg-[#1E1E1D] text-[#D97757]">
                        <Moon className="h-4 w-4" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                            {translate(locale, "settingsThemeDarkLabel")}
                          </span>
                          {theme === "dark" && <Check className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />}
                        </div>
                        <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-secondary)]">
                          {translate(locale, "settingsThemeDarkDesc")}
                        </p>
                      </div>
                    </button>

                    <button
                      type="button"
                      onClick={() => setTheme("light")}
                      className={`flex items-start gap-3 rounded-xl border p-3.5 text-left transition-colors ${
                        theme === "light"
                          ? "border-[var(--accent-primary)] bg-[var(--bg-active)]"
                          : "border-[var(--border-subtle)] bg-[var(--bg-elevated)] hover:border-[var(--border-strong)]"
                      }`}
                    >
                      <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-[#E5E3DB] bg-[#FAF9F5] text-[#C96442]">
                        <Sun className="h-4 w-4" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                            {translate(locale, "settingsThemeLightLabel")}
                          </span>
                          {theme === "light" && <Check className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />}
                        </div>
                        <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-secondary)]">
                          {translate(locale, "settingsThemeLightDesc")}
                        </p>
                      </div>
                    </button>
                  </div>
                </section>

                {/* Language & Verbosity */}
                <section className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div className="space-y-2">
                    <h3 className="text-[12px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                      {translate(locale, "settingsLanguage")}
                    </h3>
                    <div className="inline-flex w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-1">
                      <button
                        type="button"
                        onClick={() => setLocale("zh")}
                        className={`flex-1 rounded-md py-1.5 text-[12px] font-medium transition-colors ${
                          locale === "zh"
                            ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                            : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        简体中文
                      </button>
                      <button
                        type="button"
                        onClick={() => setLocale("en")}
                        className={`flex-1 rounded-md py-1.5 text-[12px] font-medium transition-colors ${
                          locale === "en"
                            ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                            : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        English
                      </button>
                    </div>
                  </div>

                  <div className="space-y-2">
                    <h3 className="text-[12px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                      {translate(locale, "settingsVerbosityLabel")}
                    </h3>
                    <div className="inline-flex w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-1">
                      {verbosityOptions.map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => setVerbosity(opt.id)}
                          className={`flex-1 rounded-md py-1.5 text-[12px] font-medium transition-colors ${
                            verbosity === opt.id
                              ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                              : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                          }`}
                        >
                          {translate(locale, opt.labelKey)}
                        </button>
                      ))}
                    </div>
                  </div>
                </section>

                {/* Runtime Info */}
                <section className="space-y-2">
                  <h3 className="text-[12px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                    {translate(locale, "settingsRuntimeInfo")}
                  </h3>
                  <div className="grid grid-cols-2 gap-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3.5 text-[12px]">
                    <div>
                      <div className="text-[10.5px] text-[var(--text-muted)]">Equaxis Runtime</div>
                      <div className="mt-0.5 font-mono text-[var(--text-primary)]">
                        v{bootstrap?.equaxisVersion ?? "—"} (Pi {bootstrap?.piVersion ?? "—"})
                      </div>
                    </div>
                    <div>
                      <div className="text-[10.5px] text-[var(--text-muted)]">Rust Native Engine</div>
                      <div className="mt-0.5 flex items-center gap-1.5 font-mono text-[var(--text-primary)]">
                        <span
                          className={`h-2 w-2 rounded-full ${
                            engineOk ? "bg-[var(--status-ok)]" : "bg-[var(--status-warn)]"
                          }`}
                        />
                        <span>
                          {engineOk
                            ? `${bootstrap?.engineHealth?.version ?? "equaxis-native"} (${bootstrap?.engineHealth?.latencyMs?.toFixed(1) ?? "<1"}ms)`
                            : translate(locale, "engineUnavailable")}
                        </span>
                      </div>
                    </div>
                  </div>
                </section>
              </div>
            )}

            {activeTab === "permissions" && (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 py-2.5">
                  <span className="text-[12px] text-[var(--text-secondary)]">
                    {translate(locale, "settingsPermissionsIntro")}
                  </span>
                  <span
                    className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                      sandboxed
                        ? "bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                        : "bg-[var(--bg-surface)] text-[var(--text-secondary)]"
                    }`}
                  >
                    {sandboxed
                      ? translate(locale, "sandboxedBadge")
                      : translate(locale, "hostBadge")}
                  </span>
                </div>

                <div className="space-y-2">
                  {PERMISSION_MODES.map((meta) => {
                    const selected = meta.id === permissionMode;
                    const bypassBlocked = Boolean(meta.requiresSandbox && !sandboxed);
                    return (
                      <button
                        key={meta.id}
                        type="button"
                        disabled={bypassBlocked}
                        onClick={() => void setPermissionMode(meta.id)}
                        className={`flex w-full items-start gap-3 rounded-xl border p-3 text-left transition-colors ${
                          bypassBlocked
                            ? "cursor-not-allowed border-[var(--border-subtle)] opacity-50"
                            : selected
                              ? "border-[var(--accent-primary)] bg-[var(--bg-active)]"
                              : "border-[var(--border-subtle)] bg-[var(--bg-elevated)] hover:border-[var(--border-strong)]"
                        }`}
                      >
                        <div className="mt-0.5 shrink-0">
                          <PermissionIcon mode={meta.id} />
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                              <span className="text-[13px] font-semibold text-[var(--text-primary)]">
                                {locale === "zh" ? meta.labelZh : meta.label}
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
                              {selected && (
                                <Check className="h-4 w-4 text-[var(--accent-primary)]" />
                              )}
                            </div>
                          </div>
                          <p className="mt-1 text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                            {bypassBlocked
                              ? translate(locale, "sandboxOnlyBypass")
                              : locale === "zh"
                                ? meta.descriptionZh
                                : meta.description}
                          </p>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {activeTab === "ssh" && (
              <div className="space-y-4">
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
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--border-strong)]"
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
                              : "border-[var(--border-subtle)] bg-[var(--bg-elevated)]"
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
                              setOpen(false);
                            }}
                            className={`rounded-lg px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                              active
                                ? "bg-[var(--accent-primary)] text-white"
                                : "border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                            }`}
                          >
                            {active
                              ? locale === "zh"
                                ? "当前使用"
                                : "Active"
                              : locale === "zh"
                                ? "切换使用"
                                : "Select"}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {activeTab === "shortcuts" && (
              <div className="space-y-3">
                <p className="text-[12px] text-[var(--text-secondary)]">
                  {translate(locale, "settingsShortcutsIntro")}
                </p>
                <div className="divide-y divide-[var(--border-subtle)] overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]">
                  {shortcuts.map((item) => (
                    <div
                      key={item.keys}
                      className="flex items-center justify-between gap-4 px-3.5 py-2.5 text-[12px]"
                    >
                      <span className="text-[var(--text-primary)]">
                        {locale === "zh" ? item.descZh : item.descEn}
                      </span>
                      <kbd className="shrink-0 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[11px] text-[var(--accent-primary)]">
                        {item.keys}
                      </kbd>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
