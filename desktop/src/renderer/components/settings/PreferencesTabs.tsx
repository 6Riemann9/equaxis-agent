import React, { useEffect, useMemo, useState } from "react";
import {
  BarChart3,
  Bell,
  Check,
  Download,
  FolderCheck,
  FolderOpen,
  FolderPlus,
  Globe,
  Lock,
  MessageSquare,
  Monitor,
  RefreshCw,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Table2,
  Trash2,
  Upload,
  User
} from "lucide-react";
import {
  PERMISSION_MODES,
  type AccentColorOption,
  type CodeThemeDark,
  type CodeThemeLight,
  type DefaultTranscriptView,
  type InactiveArchivePolicy,
  type InterfaceFontOption,
  type MotionPreference,
  type OutputStyleOption,
  type PermissionMode,
  type PrivacyOverviewData,
  type ResponseFontOption,
  type SettingsExportBundle,
  type TranscriptTextSize,
  type TranscriptWidthOption,
  type UsageModeBreakdown,
  type UsageSummaryData,
  type WorktreeLocationOption
} from "@shared/protocol";
import { getDesktopClient } from "../../lib/client";
import { translate } from "../../lib/i18n";
import { highlightCodeToHtml } from "../../lib/shiki";
import { BRAND_THEME_META, BRAND_THEME_ORDER } from "../../lib/spring";
import { useDesktopStore } from "../../store/useDesktopStore";
import {
  SegmentedControl,
  SelectControl,
  SettingRow,
  SettingSection,
  ToggleSwitch
} from "./SettingsPrimitives";

const ACCENT_PRESETS: Array<{
  id: AccentColorOption;
  labelZh: string;
  labelEn: string;
  swatch?: string;
}> = [
  { id: "teal", labelZh: "主题原色 (默认)", labelEn: "Theme Native" },
  { id: "cobalt", labelZh: "钴蓝", labelEn: "Cobalt Blue", swatch: "#3B82F6" },
  { id: "emerald", labelZh: "翡翠绿", labelEn: "Emerald", swatch: "#10B981" },
  { id: "amber", labelZh: "琥珀金", labelEn: "Amber", swatch: "#F59E0B" }
];

const LIGHT_CODE_THEMES: Array<{ value: CodeThemeLight; label: string }> = [
  { value: "github-light-default", label: "GitHub Light" },
  { value: "vitesse-light", label: "Vitesse Light" },
  { value: "one-light", label: "One Light" },
  { value: "catppuccin-latte", label: "Catppuccin Latte" },
  { value: "min-light", label: "Min Light" }
];

const DARK_CODE_THEMES: Array<{ value: CodeThemeDark; label: string }> = [
  { value: "github-dark-default", label: "GitHub Dark" },
  { value: "vitesse-dark", label: "Vitesse Dark" },
  { value: "one-dark-pro", label: "One Dark Pro" },
  { value: "tokyo-night", label: "Tokyo Night" },
  { value: "catppuccin-mocha", label: "Catppuccin Mocha" }
];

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

function formatTokenCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

/* -------------------------------------------------------------------------- */
/* 1. General Tab                                                             */
/* -------------------------------------------------------------------------- */

export const GeneralTab: React.FC<{ highlightTerm?: string }> = () => {
  const settings = useDesktopStore((s) => s.settings);
  const updateSettings = useDesktopStore((s) => s.updateSettings);
  const isZh = settings.appearance.locale === "zh";

  const [displayName, setDisplayName] = useState(settings.profile.displayName);
  const [avatar, setAvatar] = useState(settings.profile.avatar);
  const [globalInstructions, setGlobalInstructions] = useState(settings.profile.globalInstructions);
  const [savedFlag, setSavedFlag] = useState(false);

  useEffect(() => {
    setDisplayName(settings.profile.displayName);
    setAvatar(settings.profile.avatar);
    setGlobalInstructions(settings.profile.globalInstructions);
  }, [
    settings.profile.displayName,
    settings.profile.avatar,
    settings.profile.globalInstructions
  ]);

  const flashSaved = () => {
    setSavedFlag(true);
    window.setTimeout(() => setSavedFlag(false), 1500);
  };

  const commitProfilePatch = async (patch: Partial<typeof settings.profile>) => {
    await updateSettings({ profile: patch });
    flashSaved();
  };

  const avatarPreview = (avatar.trim() || displayName.trim() || "EQ").slice(0, 2).toUpperCase();

  return (
    <div className="space-y-6">
      <SettingSection
        title={isZh ? "个人资料与全局指令" : "Profile"}
        action={
          savedFlag ? (
            <span className="inline-flex items-center gap-1 text-[11.5px] font-medium text-[var(--status-ok)]">
              <Check className="h-3.5 w-3.5" />
              {isZh ? "已保存" : "Saved"}
            </span>
          ) : null
        }
      >
        <SettingRow
          title={isZh ? "头像与昵称" : "Avatar & Display Name"}
          control={
            <div className="flex items-center gap-2.5">
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-[var(--border-strong)] bg-[var(--accent-soft)] text-[11.5px] font-semibold text-[var(--accent-primary)]">
                {avatar ? avatarPreview : <User className="h-4 w-4" />}
              </div>
              <input
                value={avatar}
                maxLength={4}
                onChange={(e) => setAvatar(e.target.value)}
                onBlur={() => {
                  if (avatar !== settings.profile.avatar) {
                    void commitProfilePatch({ avatar });
                  }
                }}
                placeholder="EQ"
                aria-label="Avatar"
                className="h-8 w-16 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 text-center font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
              />
              <input
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                onBlur={() => {
                  if (displayName !== settings.profile.displayName) {
                    void commitProfilePatch({ displayName });
                  }
                }}
                placeholder={isZh ? "显示名称" : "Display name"}
                aria-label="Display name"
                className="h-8 w-36 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
              />
            </div>
          }
        />

        <SettingRow
          title={isZh ? "工作角色" : "What best describes your work?"}
          control={
            <SelectControl
              value={settings.profile.workRole}
              onChange={(val) => void commitProfilePatch({ workRole: val })}
              options={[
                { value: "", label: isZh ? "未指定" : "Select..." },
                { value: "software-engineering", label: isZh ? "软件工程" : "Software Engineering" },
                { value: "architecture", label: isZh ? "系统架构与平台" : "Architecture & Platform" },
                { value: "ai-data", label: isZh ? "AI / 数据科学" : "AI & Data Science" },
                { value: "product-design", label: isZh ? "产品与设计" : "Product & Design" },
                { value: "devops-security", label: isZh ? "运维与安全工程" : "DevOps & Security" },
                { value: "research", label: isZh ? "科研与学术" : "Research & Academia" },
                { value: "other", label: isZh ? "其他" : "Other" }
              ]}
            />
          }
        />

        <div className="space-y-2 px-4 py-3.5">
          <div className="flex items-center justify-between gap-2">
            <div className="text-[13px] font-medium text-[var(--text-primary)]">
              {isZh ? "全局指令" : "Instructions for Equaxis"}
            </div>
            {globalInstructions !== settings.profile.globalInstructions && (
              <button
                type="button"
                onClick={() => void commitProfilePatch({ globalInstructions })}
                className="rounded-lg bg-[var(--accent-primary)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)]"
              >
                {isZh ? "保存指令" : "Save"}
              </button>
            )}
          </div>
          <textarea
            rows={3}
            value={globalInstructions}
            onChange={(e) => setGlobalInstructions(e.target.value)}
            onBlur={() => {
              if (globalInstructions !== settings.profile.globalInstructions) {
                void commitProfilePatch({ globalInstructions });
              }
            }}
            placeholder={
              isZh
                ? "例如：保持回答简洁直击要点..."
                : "e.g. keep explanations brief and to the point"
            }
            className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-input)] px-3 py-2 text-[12.5px] leading-relaxed text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
          />
        </div>
      </SettingSection>

      <SettingSection title={isZh ? "语言与区域" : "Language & Region"}>
        <SettingRow
          title={translate(settings.appearance.locale, "settingsLanguage")}
          control={
            <SegmentedControl<"zh" | "en">
              value={settings.appearance.locale}
              onChange={(locale) => void updateSettings({ appearance: { locale } })}
              options={[
                { value: "zh", label: "简体中文" },
                { value: "en", label: "English" }
              ]}
            />
          }
        />
      </SettingSection>
    </div>
  );
};

/* -------------------------------------------------------------------------- */
/* 1b. Appearance Tab                                                         */
/* -------------------------------------------------------------------------- */

export const AppearanceTab: React.FC = () => {
  const settings = useDesktopStore((s) => s.settings);
  const brandTheme = useDesktopStore((s) => s.brandTheme);
  const setBrandTheme = useDesktopStore((s) => s.setBrandTheme);
  const updateSettings = useDesktopStore((s) => s.updateSettings);
  const isZh = settings.appearance.locale === "zh";

  return (
    <div className="space-y-6">
      <SettingSection title={isZh ? "外观与排版" : "Appearance"}>
        <div className="space-y-3 px-4 py-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-[13px] font-medium text-[var(--text-primary)]">
              {isZh ? "桌面主题气质" : "Theme"}
            </div>
            <button
              type="button"
              onClick={() =>
                void updateSettings({
                  appearance: {
                    theme:
                      settings.appearance.theme === "system"
                        ? brandTheme === "obsidian"
                          ? "dark"
                          : "light"
                        : "system"
                  }
                })
              }
              className={`inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-[11.5px] font-medium transition-colors ${
                settings.appearance.theme === "system"
                  ? "border-[var(--accent-primary)] bg-[var(--bg-active)] text-[var(--text-primary)]"
                  : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]"
              }`}
            >
              <Monitor className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
              <span>{isZh ? "跟随系统" : "Follow OS"}</span>
            </button>
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            {BRAND_THEME_ORDER.map((id) => {
              const meta = BRAND_THEME_META[id];
              const active = brandTheme === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => setBrandTheme(id)}
                  className={`group flex flex-col gap-2.5 rounded-xl border p-3 text-left transition-all active:scale-[0.985] ${
                    active
                      ? "border-[var(--accent-primary)] bg-[var(--bg-active)]"
                      : "border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]"
                  }`}
                >
                  <div
                    className="flex h-11 w-full items-center justify-between rounded-md border px-2.5"
                    style={{
                      backgroundColor: meta.bgHex,
                      borderColor: meta.isDark ? "rgba(255,255,255,0.10)" : "rgba(22,34,46,0.12)"
                    }}
                  >
                    <div
                      className="flex h-6 flex-1 items-center justify-between rounded-md px-2"
                      style={{ backgroundColor: meta.cardHex }}
                    >
                      <span
                        className="h-1.5 w-8 rounded-full"
                        style={{ backgroundColor: meta.accentHex }}
                      />
                      <span
                        className="h-1.5 w-1.5 rounded-full"
                        style={{ backgroundColor: meta.signalHex }}
                      />
                    </div>
                  </div>

                  <div className="flex items-start justify-between gap-1.5">
                    <div className="min-w-0">
                      <div className="truncate text-[12.5px] font-semibold text-[var(--text-primary)]">
                        {isZh ? meta.nameZh : meta.nameEn}
                      </div>
                      <div className="mt-0.5 line-clamp-1 text-[10.5px] text-[var(--text-muted)]">
                        {isZh ? meta.descZh : meta.descEn}
                      </div>
                    </div>
                    {active && (
                      <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        <SettingRow
          title={isZh ? "强调色" : "Accent color"}
          control={
            <div className="flex flex-wrap items-center gap-2">
              {ACCENT_PRESETS.map((preset) => {
                const active = settings.appearance.accentColor === preset.id;
                const swatchColor = preset.swatch ?? BRAND_THEME_META[brandTheme].swatchHex;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    title={isZh ? preset.labelZh : preset.labelEn}
                    onClick={() => void updateSettings({ appearance: { accentColor: preset.id } })}
                    className={`flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-[11px] font-medium transition-colors ${
                      active
                        ? "border-[var(--accent-primary)] bg-[var(--bg-active)] text-[var(--text-primary)]"
                        : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]"
                    }`}
                  >
                    <span
                      className="h-2.5 w-2.5 rounded-full"
                      style={{ backgroundColor: swatchColor }}
                    />
                    <span>{isZh ? preset.labelZh.split(" ")[0] : preset.labelEn}</span>
                  </button>
                );
              })}
            </div>
          }
        />

        <SettingRow
          title={isZh ? "界面字体" : "Interface font"}
          control={
            <SelectControl<InterfaceFontOption>
              value={settings.appearance.interfaceFont}
              onChange={(interfaceFont) => void updateSettings({ appearance: { interfaceFont } })}
              options={[
                { value: "sans", label: "IBM Plex Sans (默认)" },
                { value: "system", label: isZh ? "系统默认" : "System UI" },
                { value: "serif", label: isZh ? "衬线体" : "Serif" }
              ]}
            />
          }
        />

        <SettingRow
          title={isZh ? "回复字体" : "Response font"}
          control={
            <SelectControl<ResponseFontOption>
              value={settings.appearance.responseFont}
              onChange={(responseFont) => void updateSettings({ appearance: { responseFont } })}
              options={[
                { value: "sans", label: "IBM Plex Sans (默认)" },
                { value: "serif", label: isZh ? "衬线体" : "Serif" },
                { value: "mono", label: "IBM Plex Mono" }
              ]}
            />
          }
        />

        <SettingRow
          title={isZh ? "对话文本字号" : "Transcript text size"}
          control={
            <SelectControl<TranscriptTextSize>
              value={settings.appearance.transcriptTextSize}
              onChange={(transcriptTextSize) =>
                void updateSettings({ appearance: { transcriptTextSize } })
              }
              options={[
                { value: "small", label: isZh ? "紧凑 (13px)" : "Small (13px)" },
                { value: "medium", label: isZh ? "适中 (14px)" : "Medium (14px)" },
                { value: "large", label: isZh ? "宽松 (15.5px)" : "Large (15.5px)" }
              ]}
            />
          }
        />

        <SettingRow
          title={isZh ? "动效与过渡" : "Motion"}
          control={
            <SelectControl<MotionPreference>
              value={settings.appearance.motion}
              onChange={(motion) => void updateSettings({ appearance: { motion } })}
              options={[
                { value: "system", label: isZh ? "跟随系统" : "System" },
                { value: "full", label: isZh ? "完整" : "Full" },
                { value: "reduced", label: isZh ? "减弱" : "Reduced" }
              ]}
            />
          }
        />
      </SettingSection>
    </div>
  );
};

/* -------------------------------------------------------------------------- */
/* 2. Privacy & Permissions Tab                                               */
/* -------------------------------------------------------------------------- */

export const PrivacyTab: React.FC = () => {
  const cwd = useDesktopStore((s) => s.cwd);
  const settings = useDesktopStore((s) => s.settings);
  const bootstrap = useDesktopStore((s) => s.bootstrap);
  const permissionMode = useDesktopStore((s) => s.permissionMode);
  const setPermissionMode = useDesktopStore((s) => s.setPermissionMode);
  const updateSettings = useDesktopStore((s) => s.updateSettings);

  const locale = settings.appearance.locale;
  const isZh = locale === "zh";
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
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/75 px-4 py-3 text-[12px]">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[var(--text-secondary)]">
          <span>
            {isZh ? "端点" : "Endpoint"}:{" "}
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
              {overview?.otlpEnabled ? overview.otlpEndpoint || "on" : isZh ? "仅本地" : "local"}
            </code>
          </span>
          <span>
            {isZh ? "脱敏" : "Redact"}:{" "}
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
            ? translate(locale, "sandboxedBadge")
            : overview?.isLocalEndpoint
              ? isZh
                ? "本地推理"
                : "Local"
              : translate(locale, "hostBadge")}
        </span>
      </div>

      <SettingSection title={isZh ? "隐私与诊断" : "Privacy"}>
        <SettingRow
          title={isZh ? "导出与诊断脱敏" : "Redact credentials in diagnostics"}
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
          title={isZh ? "记录本地用量与耗时" : "Record local usage telemetry"}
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
          title={isZh ? "启动时检查更新" : "Check for updates on startup"}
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
          <h3 className="text-[13.5px] font-semibold text-[var(--text-primary)]">
            {isZh ? "权限模式" : "Permission Mode"}
          </h3>
          <span
            className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
              sandboxed
                ? "bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                : "bg-[var(--bg-elevated)] text-[var(--text-secondary)]"
            }`}
          >
            {sandboxed ? translate(locale, "sandboxedBadge") : translate(locale, "hostBadge")}
          </span>
        </div>

        <div className="space-y-2">
          {PERMISSION_MODES.map((meta) => {
            const selected = meta.id === permissionMode;
            const bypassNeedsToggle = Boolean(meta.requiresSandbox && !settings.code.allowBypassInSandbox);
            const bypassBlocked = Boolean(meta.requiresSandbox && (!sandboxed || bypassNeedsToggle));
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
                      : "border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 hover:border-[var(--border-strong)]"
                }`}
              >
                <div className="mt-0.5 shrink-0">
                  <PermissionIcon mode={meta.id} />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="text-[13px] font-semibold text-[var(--text-primary)]">
                        {isZh ? meta.labelZh : meta.label}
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
                      ? translate(locale, "sandboxOnlyBypass")
                      : bypassNeedsToggle && meta.requiresSandbox
                        ? isZh
                          ? "已在 Code 设置中关闭允许 Bypass 模式（allowBypassInSandbox = false）"
                          : "Disabled in Code settings (allowBypassInSandbox = false)"
                        : isZh
                          ? meta.descriptionZh
                          : meta.description}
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

/* -------------------------------------------------------------------------- */
/* 3. Usage Tab                                                               */
/* -------------------------------------------------------------------------- */

export const UsageTab: React.FC = () => {
  const cwd = useDesktopStore((s) => s.cwd);
  const locale = useDesktopStore((s) => s.settings.appearance.locale);
  const isZh = locale === "zh";

  const [days, setDays] = useState<7 | 30 | 90>(30);
  const [viewType, setViewType] = useState<"chart" | "table">("chart");
  const [data, setData] = useState<UsageSummaryData | null>(null);
  const [loading, setLoading] = useState(false);
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);

  const fetchUsage = async (windowDays: 7 | 30 | 90) => {
    if (!cwd) return;
    setLoading(true);
    try {
      const res = await getDesktopClient().usageSummary({ cwd, days: windowDays });
      setData(res);
    } catch {
      // keep previous
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void fetchUsage(days);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cwd, days]);

  const modeCards: Array<{ key: "chat" | "cowork" | "code"; title: string; color: string; stats?: UsageModeBreakdown }> = [
    { key: "chat", title: "Chat", color: "#3B82F6", stats: data?.byMode.chat },
    { key: "cowork", title: "Cowork", color: "#F59E0B", stats: data?.byMode.cowork },
    { key: "code", title: "Code", color: "var(--accent-primary)", stats: data?.byMode.code }
  ];

  const daily = data?.daily ?? [];
  const maxDailyTotal = useMemo(
    () => Math.max(1, ...daily.map((d) => d.total)),
    [daily]
  );

  const nonZeroDaily = useMemo(
    () => daily.filter((d) => d.total > 0).slice().reverse(),
    [daily]
  );

  const hoveredPoint = hoveredIdx !== null ? daily[hoveredIdx] ?? null : null;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="font-mono text-[11px] text-[var(--text-muted)]">
          {data?.sourceLabel ? `Source: ${data.sourceLabel}` : isZh ? "本地统计" : "Local metrics"}
        </div>

        <div className="flex items-center gap-2">
          <SegmentedControl<"7d" | "30d" | "90d">
            value={`${days}d`}
            onChange={(val) => setDays(val === "7d" ? 7 : val === "90d" ? 90 : 30)}
            options={[
              { value: "7d", label: "7d" },
              { value: "30d", label: "30d" },
              { value: "90d", label: "90d" }
            ]}
          />
          <button
            type="button"
            disabled={loading}
            onClick={() => void fetchUsage(days)}
            title={isZh ? "刷新统计" : "Refresh"}
            className="flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>
      </div>

      {/* 3 Mode Summary Cards */}
      <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
        {modeCards.map((card) => {
          const st = card.stats;
          return (
            <div
              key={card.key}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 p-4"
            >
              <div className="flex items-center justify-between">
                <span className="text-[12.5px] font-medium text-[var(--text-secondary)]">
                  {card.title}
                </span>
                <span className="h-2.5 w-2.5 rounded-sm" style={{ backgroundColor: card.color }} />
              </div>
              <div className="mt-1.5 flex items-baseline gap-1.5">
                <span className="tabular-nums font-mono text-[20px] font-semibold text-[var(--text-primary)]">
                  {formatTokenCount(st?.totalTokens ?? 0)}
                </span>
                <span className="text-[11px] text-[var(--text-muted)]">
                  {isZh ? "输入+输出 tokens" : "input + output tokens"}
                </span>
              </div>

              <div className="mt-3 space-y-1 text-[11.5px] text-[var(--text-muted)]">
                <div className="flex justify-between">
                  <span>Input (uncached)</span>
                  <span className="tabular-nums font-mono text-[var(--text-secondary)]">
                    {(st?.inputTokens ?? 0).toLocaleString()}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span>Output</span>
                  <span className="tabular-nums font-mono text-[var(--text-secondary)]">
                    {(st?.outputTokens ?? 0).toLocaleString()}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span>Cache read</span>
                  <span className="tabular-nums font-mono text-[var(--text-secondary)]">
                    {(st?.cacheReadTokens ?? 0).toLocaleString()}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span>Cache write</span>
                  <span className="tabular-nums font-mono text-[var(--text-secondary)]">
                    {(st?.cacheWriteTokens ?? 0).toLocaleString()}
                  </span>
                </div>
              </div>

              <div className="mt-3 flex items-center justify-between border-t border-[var(--border-subtle)] pt-2 text-[11px] text-[var(--text-muted)]">
                <span>
                  {st?.webSearches ?? 0} {isZh ? "次网页检索" : "web searches"}
                </span>
                {(st?.costUsd ?? 0) > 0 && (
                  <span className="tabular-nums font-mono text-[var(--text-secondary)]">
                    ${st!.costUsd.toFixed(3)}
                  </span>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Tokens per day chart / table */}
      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-[13.5px] font-semibold text-[var(--text-primary)]">
              {isZh ? "每日 Token 趋势" : "Tokens per day"}
            </div>
            <div className="mt-0.5 text-[11.5px] text-[var(--text-muted)]">
              {isZh ? `最近 ${days} 天按模式分布` : `Input and output tokens by mode, last ${days} days`}
            </div>
          </div>

          <SegmentedControl<"chart" | "table">
            value={viewType}
            onChange={setViewType}
            options={[
              {
                value: "chart",
                label: <BarChart3 className="h-3.5 w-3.5" />,
                title: isZh ? "柱状图" : "Chart view"
              },
              {
                value: "table",
                label: <Table2 className="h-3.5 w-3.5" />,
                title: isZh ? "明细表" : "Table view"
              }
            ]}
          />
        </div>

        {/* Legend + Hover detail */}
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
          <div className="flex items-center gap-4 text-[var(--text-secondary)]">
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-xs bg-[#3B82F6]" /> Chat
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-xs bg-[#F59E0B]" /> Cowork
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-xs bg-[var(--accent-primary)]" /> Code
            </span>
          </div>

          {hoveredPoint && (
            <div className="font-mono text-[11px] text-[var(--text-primary)]">
              {hoveredPoint.date} · {formatTokenCount(hoveredPoint.total)} total
              (Chat {formatTokenCount(hoveredPoint.chat)} / Cowork {formatTokenCount(hoveredPoint.cowork)} / Code{" "}
              {formatTokenCount(hoveredPoint.code)})
            </div>
          )}
        </div>

        {viewType === "chart" ? (
          (data?.totalTokens ?? 0) === 0 ? (
            <div className="flex h-44 flex-col items-center justify-center rounded-lg border border-dashed border-[var(--border-subtle)] bg-[var(--bg-canvas)]/50 text-center">
              <p className="text-[12.5px] text-[var(--text-secondary)]">
                {isZh ? `最近 ${days} 天暂无已记录的 Token 消耗` : `No recorded token usage in the last ${days} days`}
              </p>
            </div>
          ) : (
            <div className="w-full overflow-x-auto">
              <svg viewBox="0 0 640 180" className="h-44 w-full select-none">
                {[0, 0.5, 1].map((ratio) => {
                  const y = 148 - ratio * 124;
                  return (
                    <g key={ratio}>
                      <line
                        x1="44"
                        y1={y}
                        x2="630"
                        y2={y}
                        stroke="var(--border-subtle)"
                        strokeDasharray={ratio > 0 ? "3 3" : undefined}
                      />
                      <text
                        x="38"
                        y={y + 3}
                        textAnchor="end"
                        fill="var(--text-muted)"
                        fontSize="9"
                        fontFamily="IBM Plex Mono, JetBrains Mono, monospace"
                      >
                        {ratio === 0 ? "0" : formatTokenCount(maxDailyTotal * ratio)}
                      </text>
                    </g>
                  );
                })}

                {daily.map((pt, idx) => {
                  const chartW = 580;
                  const slotW = chartW / Math.max(1, daily.length);
                  const barW = Math.max(3, Math.min(18, slotW * 0.68));
                  const x = 48 + idx * slotW + (slotW - barW) / 2;
                  const hTotal = (pt.total / maxDailyTotal) * 124;
                  const hCode = (pt.code / maxDailyTotal) * 124;
                  const hCowork = (pt.cowork / maxDailyTotal) * 124;
                  const hChat = (pt.chat / maxDailyTotal) * 124;

                  const yCode = 148 - hCode;
                  const yCowork = yCode - hCowork;
                  const yChat = yCowork - hChat;

                  return (
                    <g
                      key={pt.date}
                      onMouseEnter={() => setHoveredIdx(idx)}
                      onMouseLeave={() => setHoveredIdx(null)}
                      className="cursor-pointer"
                    >
                      <rect x={x - 1} y={20} width={barW + 2} height={132} fill="transparent" />
                      {hTotal > 0 && (
                        <>
                          {hCode > 0 && (
                            <rect
                              x={x}
                              y={yCode}
                              width={barW}
                              height={hCode}
                              rx={1.5}
                              fill="var(--accent-primary)"
                              opacity={hoveredIdx === idx ? 1 : 0.88}
                            />
                          )}
                          {hCowork > 0 && (
                            <rect
                              x={x}
                              y={yCowork}
                              width={barW}
                              height={hCowork}
                              rx={1.5}
                              fill="#F59E0B"
                              opacity={hoveredIdx === idx ? 1 : 0.88}
                            />
                          )}
                          {hChat > 0 && (
                            <rect
                              x={x}
                              y={yChat}
                              width={barW}
                              height={hChat}
                              rx={1.5}
                              fill="#3B82F6"
                              opacity={hoveredIdx === idx ? 1 : 0.88}
                            />
                          )}
                        </>
                      )}
                    </g>
                  );
                })}

                {/* Start / Mid / End Date Labels */}
                {daily.length > 0 && (
                  <>
                    <text x="48" y="168" fill="var(--text-muted)" fontSize="9.5" fontFamily="IBM Plex Mono, JetBrains Mono, monospace">
                      {daily[0].date.slice(5)}
                    </text>
                    <text
                      x="338"
                      y="168"
                      textAnchor="middle"
                      fill="var(--text-muted)"
                      fontSize="9.5"
                      fontFamily="IBM Plex Mono, JetBrains Mono, monospace"
                    >
                      {daily[Math.floor(daily.length / 2)].date.slice(5)}
                    </text>
                    <text
                      x="628"
                      y="168"
                      textAnchor="end"
                      fill="var(--text-muted)"
                      fontSize="9.5"
                      fontFamily="IBM Plex Mono, JetBrains Mono, monospace"
                    >
                      {daily[daily.length - 1].date.slice(5)}
                    </text>
                  </>
                )}
              </svg>
            </div>
          )
        ) : nonZeroDaily.length === 0 ? (
          <div className="py-8 text-center text-[12px] text-[var(--text-muted)]">
            {isZh ? "暂无每日消费明细" : "No daily usage entries recorded yet"}
          </div>
        ) : (
          <div className="max-h-56 overflow-y-auto rounded-lg border border-[var(--border-subtle)]">
            <table className="w-full text-left text-[11.5px]">
              <thead className="sticky top-0 bg-[var(--bg-surface)] text-[var(--text-muted)]">
                <tr>
                  <th className="px-3 py-2 font-medium">{isZh ? "日期" : "Date"}</th>
                  <th className="px-3 py-2 text-right font-medium">Chat</th>
                  <th className="px-3 py-2 text-right font-medium">Cowork</th>
                  <th className="px-3 py-2 text-right font-medium">Code</th>
                  <th className="px-3 py-2 text-right font-medium">{isZh ? "合计" : "Total"}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)] font-mono">
                {nonZeroDaily.map((row) => (
                  <tr key={row.date} className="hover:bg-[var(--bg-hover)]">
                    <td className="px-3 py-1.5 text-[var(--text-primary)]">{row.date}</td>
                    <td className="px-3 py-1.5 text-right text-[var(--text-secondary)]">
                      {row.chat.toLocaleString()}
                    </td>
                    <td className="px-3 py-1.5 text-right text-[var(--text-secondary)]">
                      {row.cowork.toLocaleString()}
                    </td>
                    <td className="px-3 py-1.5 text-right text-[var(--text-secondary)]">
                      {row.code.toLocaleString()}
                    </td>
                    <td className="px-3 py-1.5 text-right font-semibold text-[var(--accent-primary)]">
                      {row.total.toLocaleString()}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};

/* -------------------------------------------------------------------------- */
/* 4. Code Tab                                                                */
/* -------------------------------------------------------------------------- */

const SAMPLE_DIFF_CODE = [
  "function greet(name: string) {",
  '  return "Hello, " + name;',
  "  return `Hello, ${name}!`;",
  "}"
].join("\n");

const CodeDiffPreview: React.FC<{
  mode: "light" | "dark";
  themeId: string;
  fontSize: number;
  fontFamily: string;
}> = ({ mode, themeId, fontSize, fontFamily }) => {
  const [highlightedLines, setHighlightedLines] = useState<string[]>([]);
  const [surfaceStyle, setSurfaceStyle] = useState<{ bg: string; fg: string }>({
    bg: mode === "light" ? "#ffffff" : "#0d1117",
    fg: mode === "light" ? "#24292f" : "#e6edf3"
  });

  useEffect(() => {
    let cancelled = false;
    void highlightCodeToHtml(SAMPLE_DIFF_CODE, "typescript", mode, themeId).then((html) => {
      if (cancelled) return;
      try {
        const doc = new DOMParser().parseFromString(html, "text/html");
        const pre = doc.querySelector("pre.shiki") as HTMLElement | null;
        if (pre) {
          setSurfaceStyle({
            bg: pre.style.backgroundColor || (mode === "light" ? "#ffffff" : "#0d1117"),
            fg: pre.style.color || (mode === "light" ? "#24292f" : "#e6edf3")
          });
        }
        const lines = Array.from(doc.querySelectorAll(".line")).map((el) => el.innerHTML);
        if (lines.length === 4) {
          setHighlightedLines(lines);
        }
      } catch {
        // ignore parse fallback
      }
    });
    return () => {
      cancelled = true;
    };
  }, [mode, themeId]);

  const rawLines = SAMPLE_DIFF_CODE.split("\n");
  const lineSpecs = [
    { num: "1", kind: "ctx" as const },
    { num: "2", kind: "del" as const },
    { num: "2", kind: "add" as const },
    { num: "3", kind: "ctx" as const }
  ];

  return (
    <div
      className="overflow-hidden rounded-xl border border-[var(--border-strong)] font-mono leading-[1.55]"
      style={{
        backgroundColor: surfaceStyle.bg,
        color: surfaceStyle.fg,
        fontSize: `${fontSize}px`,
        fontFamily: fontFamily.trim()
          ? `"${fontFamily.replace(/["\\;{}]/g, "").trim()}", var(--font-code)`
          : "var(--font-code)"
      }}
    >
      <div className="py-2">
        {lineSpecs.map((spec, idx) => {
          const rowBg =
            spec.kind === "del"
              ? mode === "light"
                ? "rgba(220, 38, 38, 0.12)"
                : "rgba(248, 113, 113, 0.14)"
              : spec.kind === "add"
                ? mode === "light"
                  ? "rgba(5, 150, 105, 0.12)"
                  : "rgba(52, 211, 153, 0.14)"
                : "transparent";
          const marker = highlightedLines[idx];
          return (
            <div
              key={`${spec.kind}-${idx}`}
              className="flex items-center px-3"
              style={{ backgroundColor: rowBg }}
            >
              <span className="w-5 shrink-0 select-none text-right opacity-45">{spec.num}</span>
              <span className="w-4 shrink-0 select-none text-center text-[10px] opacity-65">
                {spec.kind === "del" ? "-" : spec.kind === "add" ? "+" : " "}
              </span>
              {marker ? (
                <span className="truncate whitespace-pre" dangerouslySetInnerHTML={{ __html: marker }} />
              ) : (
                <span className="truncate whitespace-pre">{rawLines[idx]}</span>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
};

export const CodeTab: React.FC = () => {
  const settings = useDesktopStore((s) => s.settings);
  const updateSettings = useDesktopStore((s) => s.updateSettings);
  const isZh = settings.appearance.locale === "zh";

  const [codeFontInput, setCodeFontInput] = useState(settings.code.codeFont);
  useEffect(() => {
    setCodeFontInput(settings.code.codeFont);
  }, [settings.code.codeFont]);

  return (
    <div className="space-y-6">
      {/* Code appearance with live Shiki Light/Dark diff previews */}
      <section className="space-y-3">
        <h3 className="text-[13.5px] font-semibold text-[var(--text-primary)]">
          {isZh ? "代码外观" : "Code appearance"}
        </h3>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-2">
            <SelectControl<CodeThemeLight>
              className="w-full"
              value={settings.code.lightCodeTheme}
              onChange={(lightCodeTheme) => void updateSettings({ code: { lightCodeTheme } })}
              options={LIGHT_CODE_THEMES}
            />
            <CodeDiffPreview
              mode="light"
              themeId={settings.code.lightCodeTheme}
              fontSize={settings.code.codeFontSize}
              fontFamily={codeFontInput}
            />
          </div>
          <div className="space-y-2">
            <SelectControl<CodeThemeDark>
              className="w-full"
              value={settings.code.darkCodeTheme}
              onChange={(darkCodeTheme) => void updateSettings({ code: { darkCodeTheme } })}
              options={DARK_CODE_THEMES}
            />
            <CodeDiffPreview
              mode="dark"
              themeId={settings.code.darkCodeTheme}
              fontSize={settings.code.codeFontSize}
              fontFamily={codeFontInput}
            />
          </div>
        </div>

        <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/65">
          <SettingRow
            title={isZh ? "代码字体" : "Code font"}
            control={
              <input
                value={codeFontInput}
                onChange={(e) => setCodeFontInput(e.target.value)}
                onBlur={() => {
                  if (codeFontInput.trim() !== settings.code.codeFont) {
                    void updateSettings({ code: { codeFont: codeFontInput.trim() } });
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    void updateSettings({ code: { codeFont: codeFontInput.trim() } });
                  }
                }}
                placeholder="e.g. JetBrains Mono"
                className="h-8 w-44 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
              />
            }
          />
          <SettingRow
            title={isZh ? "代码字号" : "Code font size"}
            control={
              <SelectControl<string>
                value={String(settings.code.codeFontSize)}
                onChange={(v) => void updateSettings({ code: { codeFontSize: Number(v) } })}
                options={[
                  { value: "11", label: "11 px" },
                  { value: "12", label: "12 px" },
                  { value: "13", label: isZh ? "默认 · 13 px" : "Default · 13 px" },
                  { value: "14", label: "14 px" },
                  { value: "15", label: "15 px" },
                  { value: "16", label: "16 px" },
                  { value: "18", label: "18 px" }
                ]}
              />
            }
          />
        </div>
      </section>

      <SettingSection title={isZh ? "对话视窗" : "Transcript layout"}>
        <SettingRow
          title={isZh ? "对话阅读宽度" : "Transcript width"}
          control={
            <SelectControl<TranscriptWidthOption>
              value={settings.code.transcriptWidth}
              onChange={(transcriptWidth) => void updateSettings({ code: { transcriptWidth } })}
              options={[
                { value: "narrow", label: isZh ? "紧凑" : "Narrow" },
                { value: "wide", label: isZh ? "宽幅" : "Wide" },
                { value: "full", label: isZh ? "铺满" : "Full width" }
              ]}
            />
          }
        />
        <SettingRow
          title={isZh ? "默认展开视图" : "Default transcript view"}
          control={
            <SegmentedControl<DefaultTranscriptView>
              value={settings.code.defaultTranscriptView}
              onChange={(defaultTranscriptView) =>
                void updateSettings({ code: { defaultTranscriptView } })
              }
              options={[
                { value: "normal", label: isZh ? "标准" : "Normal" },
                { value: "thinking", label: isZh ? "含推理" : "Thinking" },
                { value: "verbose", label: isZh ? "全展开" : "Verbose" }
              ]}
            />
          }
        />
      </SettingSection>

      <SettingSection title={isZh ? "会话与运行策略" : "Sessions"}>
        <SettingRow
          title={isZh ? "允许沙箱内 Bypass 权限模式" : "Allow bypass permissions mode"}
          description={isZh ? "仅在隔离沙箱内生效" : "Sandbox environments only"}
          control={
            <ToggleSwitch
              checked={settings.code.allowBypassInSandbox}
              label="Allow bypass"
              onChange={(allowBypassInSandbox) =>
                void updateSettings({ code: { allowBypassInSandbox } })
              }
            />
          }
        />
        <SettingRow
          title={isZh ? "多智能体并行编排" : "Parallel multi-agent workflows"}
          control={
            <ToggleSwitch
              checked={settings.code.parallelWorkflows}
              label="Parallel workflows"
              onChange={(parallelWorkflows) =>
                void updateSettings({ code: { parallelWorkflows } })
              }
            />
          }
        />
        <SettingRow
          title={isZh ? "需要关注时任务栏闪烁" : "Draw attention on notifications"}
          control={
            <ToggleSwitch
              checked={settings.code.notifyAttention}
              label="Notify attention"
              onChange={(notifyAttention) => void updateSettings({ code: { notifyAttention } })}
            />
          }
        />
        <SettingRow
          title={isZh ? "运行期间保持计算机唤醒" : "Keep computer awake while working"}
          control={
            <ToggleSwitch
              checked={settings.code.keepAwakeWhileWorking}
              label="Keep awake while working"
              onChange={(keepAwakeWhileWorking) =>
                void updateSettings({ code: { keepAwakeWhileWorking } })
              }
            />
          }
        />
        <SettingRow
          indented
          title={isZh ? "使用电池供电时保持唤醒" : "Keep awake on battery power"}
          control={
            <ToggleSwitch
              checked={settings.code.keepAwakeOnBattery}
              disabled={!settings.code.keepAwakeWhileWorking}
              label="Keep awake on battery"
              onChange={(keepAwakeOnBattery) =>
                void updateSettings({ code: { keepAwakeOnBattery } })
              }
            />
          }
        />
        <SettingRow
          title={isZh ? "下一步指令建议" : "Prompt suggestions"}
          control={
            <ToggleSwitch
              checked={settings.code.promptSuggestions}
              label="Prompt suggestions"
              onChange={(promptSuggestions) =>
                void updateSettings({ code: { promptSuggestions } })
              }
            />
          }
        />
        <SettingRow
          title={isZh ? "生成总结与后续步骤" : "Summary and next steps"}
          control={
            <ToggleSwitch
              checked={settings.code.summaryAndNextSteps}
              label="Summary and next steps"
              onChange={(summaryAndNextSteps) =>
                void updateSettings({ code: { summaryAndNextSteps } })
              }
            />
          }
        />
        <SettingRow
          title={isZh ? "自动归档长期未活跃会话" : "Archive inactive sessions"}
          control={
            <SelectControl<InactiveArchivePolicy>
              value={settings.code.archiveInactiveSessions}
              onChange={(archiveInactiveSessions) =>
                void updateSettings({ code: { archiveInactiveSessions } })
              }
              options={[
                { value: "never", label: isZh ? "从不" : "Never" },
                { value: "7d", label: isZh ? "7 天后" : "After 7 days" },
                { value: "14d", label: isZh ? "14 天后" : "After 14 days" },
                { value: "30d", label: isZh ? "30 天后" : "After 30 days" }
              ]}
            />
          }
        />
        <SettingRow
          title={isZh ? "隔离 Worktree 位置" : "Worktree location"}
          control={
            <SelectControl<WorktreeLocationOption>
              value={settings.code.worktreeLocation}
              onChange={(worktreeLocation) => void updateSettings({ code: { worktreeLocation } })}
              options={[
                { value: "inside-project", label: isZh ? "项目内部" : "Inside project" },
                { value: "global-equaxis", label: isZh ? "全局目录 (~/.equaxis)" : "Global (~/.equaxis)" }
              ]}
            />
          }
        />
        <SettingRow
          title={isZh ? "异常时自动切换备用模型" : "Auto switch fallback models"}
          control={
            <ToggleSwitch
              checked={settings.code.autoSwitchModels}
              label="Auto switch models"
              onChange={(autoSwitchModels) => void updateSettings({ code: { autoSwitchModels } })}
            />
          }
        />
        <SettingRow
          title={isZh ? "默认输出风格" : "Output style"}
          control={
            <SelectControl<OutputStyleOption>
              value={settings.code.outputStyle}
              onChange={(outputStyle) => void updateSettings({ code: { outputStyle } })}
              options={[
                { value: "default", label: isZh ? "默认" : "Default" },
                { value: "concise", label: isZh ? "精炼" : "Concise" },
                { value: "detailed", label: isZh ? "详尽" : "Detailed" },
                { value: "technical", label: isZh ? "工程" : "Technical" }
              ]}
            />
          }
        />
      </SettingSection>
    </div>
  );
};

/* -------------------------------------------------------------------------- */
/* 5. Cowork Tab                                                              */
/* -------------------------------------------------------------------------- */

export const CoworkTab: React.FC = () => {
  const settings = useDesktopStore((s) => s.settings);
  const updateSettings = useDesktopStore((s) => s.updateSettings);
  const isZh = settings.appearance.locale === "zh";

  const [coworkInstr, setCoworkInstr] = useState(settings.cowork.globalInstructions);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [savedFlag, setSavedFlag] = useState(false);

  useEffect(() => {
    setCoworkInstr(settings.cowork.globalInstructions);
  }, [settings.cowork.globalInstructions]);

  const api = getDesktopClient();

  const handleChangeArtifactsDir = async () => {
    setErrorMsg(null);
    const chosen = await api.pickDirectory();
    if (!chosen) return;
    await updateSettings({ cowork: { artifactsDir: chosen } });
  };

  const handleAddTrustedFolder = async () => {
    setErrorMsg(null);
    const chosen = await api.pickDirectory();
    if (!chosen) return;
    if (settings.cowork.trustedFolders.includes(chosen)) return;
    try {
      const updated = await api.settingsUpdate({
        patch: {
          cowork: { trustedFolders: [...settings.cowork.trustedFolders, chosen] }
        }
      });
      await updateSettings({ cowork: { trustedFolders: updated.cowork.trustedFolders } });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRemoveTrustedFolder = async (folder: string) => {
    setErrorMsg(null);
    await updateSettings({
      cowork: {
        trustedFolders: settings.cowork.trustedFolders.filter((f) => f !== folder)
      }
    });
  };

  return (
    <div className="space-y-6">
      {errorMsg && (
        <div className="rounded-xl border border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] px-3.5 py-2 text-[12px] text-[var(--status-danger)]">
          {errorMsg}
        </div>
      )}

      <SettingSection
        title={isZh ? "Cowork 文件与工作目录" : "Cowork workspace & artifacts"}
        action={
          savedFlag ? (
            <span className="inline-flex items-center gap-1 text-[11.5px] text-[var(--status-ok)]">
              <Check className="h-3.5 w-3.5" />
              {isZh ? "已保存" : "Saved"}
            </span>
          ) : null
        }
      >
        <SettingRow
          title={isZh ? "Cowork 产出与归档目录" : "Cowork files"}
          description={
            <span>
              {isZh ? "持久化产物与调度结果存放路径：" : "Artifacts and scheduled task files stored at "}
              <button
                type="button"
                onClick={() => void api.openPath?.(settings.cowork.artifactsDir)}
                className="font-mono text-[var(--accent-primary)] underline underline-offset-2 hover:text-[var(--accent-hover)]"
              >
                {settings.cowork.artifactsDir || "~/.equaxis/cowork"}
              </button>
            </span>
          }
          control={
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => void api.openPath?.(settings.cowork.artifactsDir)}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                <FolderOpen className="h-3.5 w-3.5" />
                <span>{isZh ? "打开" : "Open"}</span>
              </button>
              <button
                type="button"
                onClick={() => void handleChangeArtifactsDir()}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]"
              >
                <span>{isZh ? "更改..." : "Change..."}</span>
              </button>
            </div>
          }
        />

        <div className="space-y-3 px-4 py-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-[13px] font-medium text-[var(--text-primary)]">
              {isZh ? "受信任的 Cowork 文件夹" : "Trusted Cowork folders"}
            </div>
            <button
              type="button"
              onClick={() => void handleAddTrustedFolder()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]"
            >
              <FolderPlus className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
              <span>{isZh ? "添加文件夹" : "Add folder"}</span>
            </button>
          </div>

          {settings.cowork.trustedFolders.length === 0 ? (
            <div className="rounded-lg border border-dashed border-[var(--border-subtle)] px-3 py-4 text-center text-[11.5px] text-[var(--text-muted)]">
              {isZh ? "暂无额外受信任目录" : "No additional trusted folders configured"}
            </div>
          ) : (
            <div className="space-y-1.5">
              {settings.cowork.trustedFolders.map((folder) => (
                <div
                  key={folder}
                  className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-[12px]"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <FolderCheck className="h-3.5 w-3.5 shrink-0 text-[var(--status-ok)]" />
                    <span className="truncate font-mono text-[var(--text-primary)]">{folder}</span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      onClick={() => void api.openPath?.(folder)}
                      title={isZh ? "打开目录" : "Open"}
                      className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <FolderOpen className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleRemoveTrustedFolder(folder)}
                      title={isZh ? "移除" : "Remove"}
                      className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--status-danger-soft)] hover:text-[var(--status-danger)]"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="space-y-2 px-4 py-3.5">
          <div className="flex items-center justify-between">
            <div className="text-[13px] font-medium text-[var(--text-primary)]">
              {isZh ? "Cowork 全局指令" : "Global Cowork instructions"}
            </div>
            {coworkInstr !== settings.cowork.globalInstructions && (
              <button
                type="button"
                onClick={async () => {
                  await updateSettings({ cowork: { globalInstructions: coworkInstr } });
                  setSavedFlag(true);
                  window.setTimeout(() => setSavedFlag(false), 1500);
                }}
                className="rounded-lg bg-[var(--accent-primary)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)]"
              >
                {isZh ? "保存" : "Save"}
              </button>
            )}
          </div>
          <textarea
            rows={4}
            value={coworkInstr}
            onChange={(e) => setCoworkInstr(e.target.value)}
            onBlur={async () => {
              if (coworkInstr !== settings.cowork.globalInstructions) {
                await updateSettings({ cowork: { globalInstructions: coworkInstr } });
                setSavedFlag(true);
                window.setTimeout(() => setSavedFlag(false), 1500);
              }
            }}
            placeholder={
              isZh
                ? "例如：所有长篇报告输出到 artifactsDir，高危变更必须先创建 checkpoint..."
                : "e.g. Write research summaries to Cowork artifactsDir and require checkpoints before edits..."
            }
            className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-input)] px-3 py-2 text-[12.5px] leading-relaxed text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
          />
        </div>
      </SettingSection>
    </div>
  );
};

/* -------------------------------------------------------------------------- */
/* 6. Import & Export Tab                                                     */
/* -------------------------------------------------------------------------- */

export const ImportExportTab: React.FC = () => {
  const cwd = useDesktopStore((s) => s.cwd);
  const locale = useDesktopStore((s) => s.settings.appearance.locale);
  const updateSettings = useDesktopStore((s) => s.updateSettings);
  const isZh = locale === "zh";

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
      URL.revokeObjectURL(url);
      setStatusMessage({
        kind: "ok",
        text: isZh ? "已成功导出设置与连接器策略备份（不包含任何密钥）。" : "Settings bundle exported (API keys excluded)."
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
        throw new Error(isZh ? "JSON 格式不符合 Equaxis 备份结构" : "Invalid Equaxis settings bundle structure");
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
      await updateSettings(res.importedSettings);
      setPendingBundle(null);
      setPendingFileName("");
      setStatusMessage({
        kind: "ok",
        text: isZh
          ? `导入成功（设置: ${res.settingsUpdated ? "已更新" : "跳过"}，连接器策略: ${res.policiesUpdated ? "已合并" : "跳过"}）。`
          : `Import completed (settings updated: ${res.settingsUpdated}, policies merged: ${res.policiesUpdated}).`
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

      <SettingSection title={isZh ? "导出配置备份" : "Export"}>
        <SettingRow
          title={isZh ? "附带会话摘要" : "Include session summaries"}
          control={
            <ToggleSwitch
              checked={includeSessions}
              label="Include sessions"
              onChange={setIncludeSessions}
            />
          }
        />
        <SettingRow
          title={isZh ? "导出 JSON 备份文件" : "Export settings bundle"}
          control={
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleExport()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)] disabled:opacity-50"
            >
              <Download className="h-3.5 w-3.5" />
              <span>{isZh ? "导出 JSON..." : "Export..."}</span>
            </button>
          }
        />
      </SettingSection>

      <SettingSection title={isZh ? "导入配置" : "Import"}>
        <SettingRow
          title={isZh ? "从 JSON 文件恢复配置与连接器策略" : "Import from Equaxis JSON bundle"}
          description={
            pendingBundle ? (
              <span className="font-mono text-[var(--accent-primary)]">
                {pendingFileName} · {Object.keys(pendingBundle.connectorPolicies ?? {}).length} policies
              </span>
            ) : undefined
          }
          control={
            <div className="flex items-center gap-2">
              <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]">
                <Upload className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                <span>{isZh ? "选择文件..." : "Import..."}</span>
                <input
                  type="file"
                  accept=".json,application/json"
                  className="hidden"
                  onChange={(e) => void handlePickImportFile(e)}
                />
              </label>
              {pendingBundle && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleConfirmImport()}
                  className="rounded-lg bg-[var(--accent-primary)] px-3 py-1.5 text-[12px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)]"
                >
                  {isZh ? "确认应用" : "Apply"}
                </button>
              )}
            </div>
          }
        />
      </SettingSection>
    </div>
  );
};

/* -------------------------------------------------------------------------- */
/* 10. Notifications Tab (Phase 1 entry + existing notifyAttention)           */
/* -------------------------------------------------------------------------- */

export const NotificationsTab: React.FC = () => {
  const settings = useDesktopStore((s) => s.settings);
  const updateSettings = useDesktopStore((s) => s.updateSettings);
  const isZh = settings.appearance.locale === "zh";

  return (
    <div className="space-y-6">
      <SettingSection
        title={isZh ? "桌面端提醒" : "Desktop notifications"}
        description={
          isZh
            ? "阶段 3 将接入原生系统通知中心、提示音与按事件粒度订阅"
            : "OS native banners, sound cues, and per-event filters arrive in Phase 3"
        }
      >
        <SettingRow
          icon={<Bell className="h-4 w-4 text-[var(--accent-primary)]" />}
          title={isZh ? "需要关注时任务栏闪烁" : "Draw attention on notifications"}
          description={
            isZh
              ? "会话需要审批或长耗时任务待处理时突出提醒窗口"
              : "Highlight the app window when attention or approval is needed"
          }
          control={
            <ToggleSwitch
              checked={settings.code.notifyAttention}
              label="Notify attention"
              onChange={(notifyAttention) => void updateSettings({ code: { notifyAttention } })}
            />
          }
        />
      </SettingSection>

      <SettingSection title={isZh ? "通知渠道规划" : "Upcoming notification channels"}>
        <div className="space-y-1.5 px-4 py-3.5 text-[12px] text-[var(--text-secondary)]">
          <div className="font-medium text-[var(--text-primary)]">
            {isZh ? "计划支持（阶段 3）" : "Planned for Phase 3"}
          </div>
          <p className="leading-relaxed">
            {isZh
              ? "支持 Electron 原生弹窗、仅失焦提醒、提示音选择，以及与伴生通知模块（OS Toast / Telegram / ntfy / Webhook）的统一配置。"
              : "Native OS notifications, unfocused-only gating, chime selection, and unified Webhook / Telegram / ntfy channels."}
          </p>
        </div>
      </SettingSection>
    </div>
  );
};

/* -------------------------------------------------------------------------- */
/* 11. Browser Tab (Phase 1 entry + Phase 4 roadmap)                          */
/* -------------------------------------------------------------------------- */

export const BrowserTab: React.FC = () => {
  const locale = useDesktopStore((s) => s.locale);
  const isZh = locale === "zh";

  return (
    <div className="space-y-6">
      <SettingSection
        title={isZh ? "浏览器执行能力" : "Browser runtime"}
        description={
          isZh
            ? "当前仅支持本地 Dev Server 预览与静态网页抓取；阶段 4 将接入双模式托管浏览器"
            : "Dual-mode Playwright & local Chrome/Edge CDP arrives in Phase 4"
        }
      >
        <SettingRow
          icon={<Globe className="h-4 w-4 text-[var(--accent-primary)]" />}
          title={isZh ? "当前工作模式" : "Active browser mode"}
          description={
            isZh
              ? "App Preview 仅限本地 127.0.0.1 / localhost；外网网页使用只读 web-crawler 扩展"
              : "App Preview is scoped to loopback servers; external pages use static web-crawler"
          }
          control={
            <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 font-mono text-[11px] text-[var(--text-secondary)]">
              {isZh ? "仅预览 & 静态抓取" : "Preview + Crawler"}
            </span>
          }
        />
      </SettingSection>

      <SettingSection title={isZh ? "双模式路线图（阶段 4）" : "Dual-mode roadmap (Phase 4)"}>
        <div className="space-y-1.5 px-4 py-3.5 text-[12px] text-[var(--text-secondary)]">
          <div className="font-medium text-[var(--text-primary)]">
            {isZh ? "托管 Playwright + 连接本机 Chrome / Edge CDP" : "Managed Playwright + Chrome/Edge CDP"}
          </div>
          <p className="leading-relaxed">
            {isZh
              ? "支持 JS 渲染页面、点击填表、截图、Console/Network 排查、本机登录态复用、域名白名单与代理配置。"
              : "Full interactive navigation, screenshots, console/network diagnostics, local browser profile attachment via CDP, and domain allowlists."}
          </p>
        </div>
      </SettingSection>
    </div>
  );
};

/* -------------------------------------------------------------------------- */
/* 12. Projects & Unassigned Sessions Tabs (Phase 1 entries -> Phase 2 full)  */
/* -------------------------------------------------------------------------- */

export const ProjectsTab: React.FC = () => {
  const cwd = useDesktopStore((s) => s.cwd);
  const recentWorkspaces = useDesktopStore((s) => s.recentWorkspaces);
  const switchWorkspace = useDesktopStore((s) => s.switchWorkspace);
  const pickWorkspaceDirectory = useDesktopStore((s) => s.pickWorkspaceDirectory);
  const setSettingsOpen = useDesktopStore((s) => s.setSettingsOpen);
  const locale = useDesktopStore((s) => s.locale);
  const isZh = locale === "zh";

  const projects = useMemo(() => {
    const out: string[] = [];
    for (const item of [cwd, ...recentWorkspaces]) {
      const clean = item?.trim();
      if (clean && !out.includes(clean)) out.push(clean);
    }
    return out;
  }, [cwd, recentWorkspaces]);

  return (
    <div className="space-y-6">
      <SettingSection
        title={isZh ? "已打开项目列表" : "Projects"}
        description={
          isZh
            ? "快速切换当前活动项目；阶段 2 将持久化项目注册表并开放单项目 .pi/equaxis.json 独立配置"
            : "Switch active workspaces; Phase 2 adds persistence and per-project .pi/equaxis.json overrides"
        }
        action={
          <button
            type="button"
            onClick={() => void pickWorkspaceDirectory()}
            className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]"
          >
            <FolderPlus className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
            <span>{isZh ? "打开项目..." : "Open project..."}</span>
          </button>
        }
      >
        {projects.length === 0 ? (
          <div className="px-4 py-6 text-center text-[12px] text-[var(--text-muted)]">
            {isZh ? "暂未打开任何工作区目录" : "No workspace folders opened yet"}
          </div>
        ) : (
          projects.map((projPath) => {
            const active = projPath === cwd;
            const folderName = projPath.split(/[\\/]/).filter(Boolean).pop() || projPath;
            return (
              <div
                key={projPath}
                className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-[12px]"
              >
                <div className="flex min-w-0 flex-1 items-center gap-2.5">
                  <FolderCheck
                    className={`h-4 w-4 shrink-0 ${
                      active ? "text-[var(--accent-primary)]" : "text-[var(--text-muted)]"
                    }`}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate font-medium text-[var(--text-primary)]">
                        {folderName}
                      </span>
                      {active && (
                        <span className="rounded-md bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent-primary)]">
                          {isZh ? "当前活动" : "Active"}
                        </span>
                      )}
                    </div>
                    <div className="truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                      {projPath}
                    </div>
                  </div>
                </div>
                {!active && (
                  <button
                    type="button"
                    onClick={async () => {
                      await switchWorkspace(projPath);
                      setSettingsOpen(false);
                    }}
                    className="rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]"
                  >
                    {isZh ? "切换工作区" : "Switch"}
                  </button>
                )}
              </div>
            );
          })
        )}
      </SettingSection>
    </div>
  );
};

export const UnassignedSessionsTab: React.FC = () => {
  const sessions = useDesktopStore((s) => s.sessions);
  const locale = useDesktopStore((s) => s.locale);
  const isZh = locale === "zh";

  return (
    <div className="space-y-6">
      <SettingSection
        title={isZh ? "未归属项目 / 会话管理" : "Unassigned & Orphan Sessions"}
        description={
          isZh
            ? "阶段 2 将汇集全量跨项目与目录失效的孤立会话，支持永久删除、重新归属项目与批量清理"
            : "Phase 2 brings global session aggregation, project reassignment, and permanent JSONL deletion"
        }
      >
        <SettingRow
          icon={<MessageSquare className="h-4 w-4 text-[var(--accent-primary)]" />}
          title={isZh ? "当前工作区已加载会话数" : "Sessions in active workspace"}
          description={
            isZh
              ? "目前侧栏按当前活动目录加载历史会话；全量索引与清理入口将在下一步补齐"
              : "Currently scoped to active workspace; full cross-project browser arriving next"
          }
          control={
            <span className="tabular-nums rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 font-mono text-[12px] font-semibold text-[var(--text-primary)]">
              {sessions.length}
            </span>
          }
        />
      </SettingSection>
    </div>
  );
};
