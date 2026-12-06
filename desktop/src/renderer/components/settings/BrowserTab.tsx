import React, { useEffect, useState } from "react";
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  ExternalLink,
  FolderOpen,
  Globe,
  Loader2,
  Play,
  Radar,
  RefreshCw,
  Shield,
  Square,
  Trash2
} from "lucide-react";
import type {
  BrowserConnectionTestResult,
  BrowserMode,
  BrowserRuntimeStatus,
  BrowserScreenshotResult,
  DetectedBrowserEntry
} from "@shared/protocol";
import { getDesktopClient } from "../../lib/client";
import { useDesktopStore } from "../../store/useDesktopStore";
import {
  SegmentedControl,
  SelectControl,
  SettingRow,
  SettingSection,
  ToggleSwitch
} from "./SettingsPrimitives";

type ViewportPreset = "1280x800" | "1440x900" | "390x844";

function resolveViewportPreset(w: number, h: number): ViewportPreset {
  if (w === 1440 && h === 900) return "1440x900";
  if (w === 390 && h === 844) return "390x844";
  return "1280x800";
}

function parseDomainText(raw: string): string[] {
  return raw
    .split(/[\r\n,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export const BrowserTab: React.FC = () => {
  const settings = useDesktopStore((s) => s.settings);
  const updateSettings = useDesktopStore((s) => s.updateSettings);
  const isZh = settings.appearance.locale === "zh";
  const b = settings.browser;
  const api = getDesktopClient();

  const [status, setStatus] = useState<BrowserRuntimeStatus | null>(null);
  const [detected, setDetected] = useState<DetectedBrowserEntry[]>([]);
  const [detecting, setDetecting] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<BrowserConnectionTestResult | null>(null);
  const [launching, setLaunching] = useState(false);
  const [clearingProfile, setClearingProfile] = useState(false);
  const [profileMessage, setProfileMessage] = useState<string | null>(null);

  const [navUrl, setNavUrl] = useState("http://127.0.0.1:30142/");
  const [navLoading, setNavLoading] = useState(false);
  const [shotLoading, setShotLoading] = useState(false);
  const [screenshot, setScreenshot] = useState<BrowserScreenshotResult | null>(null);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);

  const [executablePathDraft, setExecutablePathDraft] = useState(b.executablePath);
  const [cdpEndpointDraft, setCdpEndpointDraft] = useState(b.cdpEndpoint);
  const [profileDirDraft, setProfileDirDraft] = useState(b.profileDir);
  const [allowedDomainsDraft, setAllowedDomainsDraft] = useState(b.allowedDomains.join("\n"));
  const [blockedDomainsDraft, setBlockedDomainsDraft] = useState(b.blockedDomains.join("\n"));
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);

  useEffect(() => {
    setExecutablePathDraft(b.executablePath);
    setCdpEndpointDraft(b.cdpEndpoint);
    setProfileDirDraft(b.profileDir);
    setAllowedDomainsDraft(b.allowedDomains.join("\n"));
    setBlockedDomainsDraft(b.blockedDomains.join("\n"));
  }, [
    b.executablePath,
    b.cdpEndpoint,
    b.profileDir,
    b.allowedDomains,
    b.blockedDomains
  ]);

  const refreshStatusAndDetect = async () => {
    try {
      const [st, det] = await Promise.all([
        api.browserStatus(),
        api.browserDetect()
      ]);
      setStatus(st);
      setDetected(det);
    } catch {
      // ignore initial probe error
    }
  };

  useEffect(() => {
    void refreshStatusAndDetect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleDetectBrowsers = async () => {
    setDetecting(true);
    try {
      const list = await api.browserDetect();
      setDetected(list);
    } finally {
      setDetecting(false);
    }
  };

  const handleTestConnection = async () => {
    setTesting(true);
    setTestResult(null);
    setRuntimeError(null);
    try {
      const res = await api.browserTestConnection({
        override: {
          mode: b.mode,
          executablePath: executablePathDraft.trim(),
          cdpEndpoint: cdpEndpointDraft.trim() || b.cdpEndpoint
        }
      });
      setTestResult(res);
      if (res.detectedBrowsers?.length) {
        setDetected(res.detectedBrowsers);
      }
    } catch (err) {
      setTestResult({
        ok: false,
        mode: b.mode,
        tabs: [],
        detectedBrowsers: detected,
        error: err instanceof Error ? err.message : String(err)
      });
    } finally {
      setTesting(false);
    }
  };

  const handleLaunchOrStop = async () => {
    setLaunching(true);
    setRuntimeError(null);
    try {
      if (status?.running) {
        const next = await api.browserStop();
        setStatus(next);
        setScreenshot(null);
      } else {
        const next = await api.browserLaunch();
        setStatus(next);
      }
    } catch (err) {
      setRuntimeError(err instanceof Error ? err.message : String(err));
    } finally {
      setLaunching(false);
    }
  };

  const handleNavigate = async () => {
    const url = navUrl.trim();
    if (!url || navLoading) return;
    setNavLoading(true);
    setRuntimeError(null);
    try {
      await api.browserNavigate({ url });
      const st = await api.browserStatus();
      setStatus(st);
    } catch (err) {
      setRuntimeError(err instanceof Error ? err.message : String(err));
    } finally {
      setNavLoading(false);
    }
  };

  const handleScreenshot = async () => {
    if (shotLoading) return;
    setShotLoading(true);
    setRuntimeError(null);
    try {
      const res = await api.browserScreenshot({ fullPage: false });
      setScreenshot(res);
      const st = await api.browserStatus();
      setStatus(st);
    } catch (err) {
      setRuntimeError(err instanceof Error ? err.message : String(err));
    } finally {
      setShotLoading(false);
    }
  };

  const handleClearProfile = async () => {
    setClearingProfile(true);
    setProfileMessage(null);
    setRuntimeError(null);
    try {
      const res = await api.browserClearProfile();
      setProfileMessage(
        isZh
          ? `已清理用户目录：${res.profileDir}`
          : `Cleared profile directory: ${res.profileDir}`
      );
      const st = await api.browserStatus();
      setStatus(st);
    } catch (err) {
      setRuntimeError(err instanceof Error ? err.message : String(err));
    } finally {
      setClearingProfile(false);
    }
  };

  const handleSaveConfig = async () => {
    setSaving(true);
    setSaveError(null);
    setSavedNotice(false);
    try {
      await updateSettings(
        {
          browser: {
            executablePath: executablePathDraft.trim(),
            cdpEndpoint: cdpEndpointDraft.trim() || "http://127.0.0.1:9222",
            profileDir: profileDirDraft.trim() || undefined,
            allowedDomains: parseDomainText(allowedDomainsDraft),
            blockedDomains: parseDomainText(blockedDomainsDraft)
          }
        },
        { throwOnError: true }
      );
      setSavedNotice(true);
      setTimeout(() => setSavedNotice(false), 2000);
      await refreshStatusAndDetect();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const isRunning = Boolean(status?.running);
  const isDisabled = b.mode === "disabled";

  return (
    <div className="space-y-6" data-testid="browser-settings-panel">
      <SettingSection
        title={isZh ? "浏览器模式与实时状态" : "Browser mode & live runtime"}
        description={
          isZh
            ? "为 Agent 提供真实 JS 渲染、DOM 交互、截图与 Console/Network 排查能力"
            : "Give Agent real JS rendering, DOM interaction, screenshots, and Console/Network diagnostics"
        }
        action={
          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="browser-test-btn"
              disabled={testing}
              onClick={() => void handleTestConnection()}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-[12px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)] disabled:opacity-50"
            >
              {testing ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Radar className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
              )}
              <span>{isZh ? "检测环境" : "Test"}</span>
            </button>

            <button
              type="button"
              data-testid={isRunning ? "browser-stop-btn" : "browser-launch-btn"}
              disabled={launching || isDisabled}
              onClick={() => void handleLaunchOrStop()}
              className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-[12px] font-medium transition-colors disabled:opacity-45 ${
                isRunning
                  ? "border-[var(--status-danger)]/40 bg-[var(--status-danger)]/10 text-[var(--status-danger)]"
                  : "border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] text-[var(--accent-primary)] hover:bg-[var(--accent-primary)]/15"
              }`}
            >
              {launching ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : isRunning ? (
                <Square className="h-3 w-3 fill-current" />
              ) : (
                <Play className="h-3 w-3 fill-current" />
              )}
              <span>
                {isRunning
                  ? isZh
                    ? "断开/停止"
                    : "Stop"
                  : b.mode === "cdp"
                    ? isZh
                      ? "连接 CDP"
                      : "Attach CDP"
                    : isZh
                      ? "启动实例"
                      : "Launch"}
              </span>
            </button>
          </div>
        }
      >
        <SettingRow
          icon={<Globe className="h-4 w-4 text-[var(--accent-primary)]" />}
          title={isZh ? "运行时模式" : "Browser mode"}
          description={
            b.mode === "managed"
              ? isZh
                ? "由 Equaxis 托管启动本机 Chromium（支持独立 Profile 持久化登录态）"
                : "Equaxis spawns and manages a dedicated local Chromium instance"
              : b.mode === "cdp"
                ? isZh
                  ? "通过 DevTools CDP 协议接入你已打开登录态的本机 Chrome / Edge"
                  : "Attach via loopback DevTools CDP to your running Chrome or Edge"
                : isZh
                  ? "已禁用交互式浏览器工具 browser_action"
                  : "Interactive browser_action tool is disabled"
          }
          control={
            <SegmentedControl<BrowserMode>
              value={b.mode}
              onChange={(mode) => {
                setTestResult(null);
                setRuntimeError(null);
                void updateSettings({ browser: { mode } });
              }}
              options={[
                { value: "managed", label: isZh ? "托管浏览器" : "Managed" },
                { value: "cdp", label: isZh ? "本机 CDP" : "Local CDP" },
                { value: "disabled", label: isZh ? "禁用" : "Disabled" }
              ]}
            />
          }
        />

        <div className="flex flex-wrap items-center justify-between gap-2 bg-[var(--bg-canvas)]/45 px-4 py-2.5 text-[11.5px]">
          <div className="flex items-center gap-2">
            <span
              className={`h-2 w-2 rounded-full ${
                isRunning
                  ? "bg-[var(--status-ok)]"
                  : isDisabled
                    ? "bg-[var(--text-muted)]"
                    : "bg-[var(--status-warn)]"
              }`}
            />
            <span className="font-medium text-[var(--text-primary)]">
              {isRunning
                ? isZh
                  ? "已连接"
                  : "Connected"
                : isDisabled
                  ? isZh
                    ? "已禁用"
                    : "Disabled"
                  : isZh
                    ? "就绪（按需启动）"
                    : "Idle (lazy launch)"}
            </span>
            {status?.browserVersion && (
              <span className="font-mono text-[11px] text-[var(--text-secondary)]">
                · {status.browserVersion}
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] text-[var(--text-secondary)]">
            <span>tabs:{status?.tabs?.length ?? 0}</span>
            <span>console:{status?.consoleCount ?? 0}</span>
            <span>network:{status?.networkCount ?? 0}</span>
          </div>
        </div>
      </SettingSection>

      {testResult && (
        <div
          data-testid="browser-test-result"
          className={`flex items-start gap-2.5 rounded-xl border px-4 py-3 text-[12px] ${
            testResult.ok
              ? "border-[var(--status-ok)]/35 bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
              : "border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] text-[var(--status-danger)]"
          }`}
        >
          {testResult.ok ? (
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
          ) : (
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          )}
          <div className="min-w-0 flex-1 space-y-1">
            <div className="font-medium">
              {testResult.ok
                ? isZh
                  ? testResult.mode === "cdp"
                    ? `CDP 端点可用${testResult.browserVersion ? ` (${testResult.browserVersion})` : ""}`
                    : "托管浏览器可执行文件就绪"
                  : isZh
                    ? "检测通过"
                    : "Check succeeded"
                : isZh
                  ? `检测未通过：${testResult.error ?? "不可用"}`
                  : `Check failed: ${testResult.error ?? "unavailable"}`}
            </div>
            <div className="flex flex-wrap gap-3 font-mono text-[11px] opacity-90">
              {testResult.executablePath && <span>exec:{testResult.executablePath}</span>}
              {testResult.cdpEndpoint && <span>cdp:{testResult.cdpEndpoint}</span>}
              {typeof testResult.latencyMs === "number" && (
                <span>latency:{testResult.latencyMs}ms</span>
              )}
              <span>detected:{testResult.detectedBrowsers.length}</span>
              {testResult.tabs.length > 0 && <span>tabs:{testResult.tabs.length}</span>}
            </div>
          </div>
        </div>
      )}

      {runtimeError && (
        <div className="flex items-start gap-2 rounded-xl border border-[var(--status-danger)]/40 bg-[var(--status-danger)]/10 px-4 py-3 text-[12px] text-[var(--status-danger)]">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{runtimeError}</span>
        </div>
      )}

      {isRunning && (
        <SettingSection
          title={isZh ? "实时调试与截图预览" : "Live inspection"}
          description={
            status?.activeUrl
              ? `${status.activeTitle || "Untitled"} — ${status.activeUrl}`
              : isZh
                ? "直接控制当前页面导航与抓屏"
                : "Navigate active page or capture PNG screenshot"
          }
        >
          <div className="space-y-3 px-4 py-3.5">
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="url"
                value={navUrl}
                onChange={(e) => setNavUrl(e.target.value)}
                placeholder="https://example.com"
                className="h-8 min-w-[200px] flex-1 rounded-lg border border-[var(--border-strong)]/80 bg-[var(--bg-input)] px-3 font-mono text-[12px] text-[var(--text-primary)] outline-none transition-all focus:border-[var(--accent-primary)] focus:ring-2 focus:ring-[var(--accent-soft)]"
              />
              <button
                type="button"
                data-testid="browser-nav-btn"
                disabled={navLoading}
                onClick={() => void handleNavigate()}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--border-strong)]/85 bg-[var(--bg-surface)] px-3 text-[12px] font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--accent-primary)] disabled:opacity-50"
              >
                {navLoading ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <ExternalLink className="h-3.5 w-3.5" />
                )}
                <span>{isZh ? "前往" : "Go"}</span>
              </button>
              <button
                type="button"
                data-testid="browser-screenshot-btn"
                disabled={shotLoading}
                onClick={() => void handleScreenshot()}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] px-3 text-[12px] font-medium text-[var(--accent-primary)] transition-colors hover:bg-[var(--accent-primary)]/15 disabled:opacity-50"
              >
                {shotLoading ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Camera className="h-3.5 w-3.5" />
                )}
                <span>{isZh ? "截图" : "Screenshot"}</span>
              </button>
            </div>

            {screenshot && (
              <div className="overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]">
                <img
                  src={screenshot.dataUrl}
                  alt={screenshot.title || "Browser screenshot"}
                  className="max-h-72 w-full object-contain"
                />
              </div>
            )}
          </div>
        </SettingSection>
      )}

      {b.mode === "managed" && (
        <SettingSection
          title={isZh ? "托管 Chromium 与 Profile 配置" : "Managed Chromium & profile"}
          description={
            isZh
              ? "自动扫描本机 Chrome / Edge / Brave / Chromium，并管理持久化用户目录"
              : "Configure executable discovery, headless execution, viewport size, and profile state"
          }
          action={
            <button
              type="button"
              data-testid="browser-detect-btn"
              disabled={detecting}
              onClick={() => void handleDetectBrowsers()}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 text-[11.5px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${detecting ? "animate-spin" : ""}`} />
              <span>{isZh ? "重新扫描" : "Re-scan"}</span>
            </button>
          }
        >
          <div className="space-y-3 px-4 py-3.5">
            {detected.length > 0 ? (
              <div className="flex flex-wrap gap-1.5">
                {detected.map((item) => {
                  const selected =
                    executablePathDraft.trim().toLowerCase() === item.executablePath.toLowerCase();
                  return (
                    <button
                      key={item.executablePath}
                      type="button"
                      onClick={() => setExecutablePathDraft(item.executablePath)}
                      className={`rounded-lg border px-2.5 py-1 text-[11.5px] transition-colors ${
                        selected
                          ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                          : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]"
                      }`}
                    >
                      {item.name}
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="text-[11.5px] text-[var(--text-muted)]">
                {isZh
                  ? "暂未自动探测到常见浏览器，可在下方手动指定浏览器可执行文件路径"
                  : "No common Chromium browser auto-detected; specify executable path below"}
              </div>
            )}

            <div className="space-y-1.5">
              <label className="text-[12px] font-medium text-[var(--text-primary)]">
                {isZh ? "浏览器可执行路径（留空则自动选用首个探测结果）" : "Executable path (auto if empty)"}
              </label>
              <input
                type="text"
                value={executablePathDraft}
                onChange={(e) => setExecutablePathDraft(e.target.value)}
                placeholder={detected[0]?.executablePath ?? "chrome.exe / msedge.exe"}
                className="h-8 w-full rounded-lg border border-[var(--border-strong)]/80 bg-[var(--bg-input)] px-3 font-mono text-[12px] text-[var(--text-primary)] outline-none transition-all focus:border-[var(--accent-primary)] focus:ring-2 focus:ring-[var(--accent-soft)]"
              />
            </div>
          </div>

          <SettingRow
            title={isZh ? "无头模式运行 (Headless)" : "Run headless"}
            description={
              isZh
                ? "开启后浏览器在后台静默运行而不弹出可见窗口；需要扫码登录时可关闭"
                : "Hide browser window during automated runs; disable when manual sign-in is needed"
            }
            control={
              <ToggleSwitch
                checked={b.headless}
                label="Run headless"
                onChange={(headless) => void updateSettings({ browser: { headless } })}
              />
            }
          />

          <SettingRow
            title={isZh ? "持久化登录态与 Cookie" : "Persist profile & cookies"}
            description={
              isZh
                ? "关闭时每次会话使用全新临时 Profile，退出自动销毁"
                : "When off, launches a clean ephemeral profile per session and removes it on stop"
            }
            control={
              <ToggleSwitch
                checked={b.persistProfile}
                label="Persist profile"
                onChange={(persistProfile) => void updateSettings({ browser: { persistProfile } })}
              />
            }
          />

          <SettingRow
            title={isZh ? "默认视口尺寸" : "Viewport size"}
            control={
              <SegmentedControl<ViewportPreset>
                value={resolveViewportPreset(b.viewportWidth, b.viewportHeight)}
                onChange={(preset) => {
                  const map: Record<ViewportPreset, [number, number]> = {
                    "1280x800": [1280, 800],
                    "1440x900": [1440, 900],
                    "390x844": [390, 844]
                  };
                  const [viewportWidth, viewportHeight] = map[preset];
                  void updateSettings({ browser: { viewportWidth, viewportHeight } });
                }}
                options={[
                  { value: "1280x800", label: "1280×800" },
                  { value: "1440x900", label: "1440×900" },
                  { value: "390x844", label: "390×844" }
                ]}
              />
            }
          />

          <SettingRow
            icon={<FolderOpen className="h-4 w-4" />}
            title={isZh ? "用户数据目录 (User Data Dir)" : "Profile directory"}
            description={
              <div className="space-y-1">
                <input
                  type="text"
                  value={profileDirDraft}
                  onChange={(e) => setProfileDirDraft(e.target.value)}
                  className="h-8 w-full min-w-[260px] rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 font-mono text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                />
                {profileMessage && (
                  <div className="text-[11px] text-[var(--status-ok)]">
                    {profileMessage}
                  </div>
                )}
              </div>
            }
            control={
              <button
                type="button"
                data-testid="browser-clear-profile-btn"
                disabled={clearingProfile}
                onClick={() => void handleClearProfile()}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-[11.5px] font-medium text-[var(--text-secondary)] hover:border-[var(--status-danger)] hover:text-[var(--status-danger)]"
              >
                {clearingProfile ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Trash2 className="h-3.5 w-3.5" />
                )}
                <span>{isZh ? "清空登录态" : "Clear profile"}</span>
              </button>
            }
          />
        </SettingSection>
      )}

      {b.mode === "cdp" && (
        <SettingSection
          title={isZh ? "连接本机 Chrome / Edge CDP 端口" : "Local Chrome / Edge CDP"}
          description={
            isZh
              ? "出于安全边界限制，CDP 端点仅允许连接本机 loopback 地址 (127.0.0.1 / localhost / ::1)"
              : "CDP attachment is restricted to loopback endpoints (127.0.0.1 / localhost / ::1)"
          }
        >
          <div className="space-y-3 px-4 py-3.5">
            <div className="space-y-1.5">
              <label className="text-[12px] font-medium text-[var(--text-primary)]">
                CDP Endpoint URL
              </label>
              <input
                type="url"
                data-testid="browser-cdp-input"
                value={cdpEndpointDraft}
                onChange={(e) => setCdpEndpointDraft(e.target.value)}
                placeholder="http://127.0.0.1:9222"
                className="h-8 w-full rounded-lg border border-[var(--border-strong)]/80 bg-[var(--bg-input)] px-3 font-mono text-[12px] text-[var(--text-primary)] outline-none transition-all focus:border-[var(--accent-primary)] focus:ring-2 focus:ring-[var(--accent-soft)]"
              />
            </div>
            <div className="rounded-lg bg-[var(--bg-canvas)]/70 px-3 py-2 text-[11.5px] text-[var(--text-secondary)] ring-1 ring-[var(--border-subtle)]/65">
              <div className="font-medium text-[var(--text-primary)]">
                {isZh ? "以调试端口启动本机 Chrome / Edge 示例：" : "Example launch flags:"}
              </div>
              <code className="mt-1 block font-mono text-[11px] text-[var(--accent-primary)]">
                chrome.exe --remote-debugging-port=9222
              </code>
            </div>
          </div>
        </SettingSection>
      )}

      <SettingSection
        title={isZh ? "域名白名单、隐私与超时治理" : "Domain policy, proxy & timeouts"}
        description={
          isZh
            ? "重定向后的最终落地 URL 同样受此策略校验；白名单留空代表允许除黑名单外所有公网域名"
            : "Both initial URLs and final redirects are validated; leave allowlist blank to permit public domains except blocklist"
        }
        action={
          <button
            type="button"
            data-testid="browser-save-btn"
            disabled={saving}
            onClick={() => void handleSaveConfig()}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] px-3 text-[12px] font-medium text-[var(--accent-primary)] hover:bg-[var(--accent-primary)]/15 disabled:opacity-50"
          >
            {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            <span>
              {savedNotice
                ? isZh
                  ? "已保存"
                  : "Saved"
                : isZh
                  ? "保存路径与策略"
                  : "Save browser config"}
            </span>
          </button>
        }
      >
        {saveError && (
          <div className="bg-[var(--status-danger)]/10 px-4 py-2.5 text-[12px] text-[var(--status-danger)]">
            {saveError}
          </div>
        )}

        <SettingRow
          icon={<Shield className="h-4 w-4 text-[var(--accent-primary)]" />}
          title={isZh ? "允许访问本地回环 (localhost / 127.0.0.1)" : "Allow localhost / loopback"}
          description={
            isZh
              ? "关闭后将禁止浏览器工具访问本机运行中的开发服务器与内部端口"
              : "Disable to block browser_action from reaching local dev servers"
          }
          control={
            <ToggleSwitch
              checked={b.allowLocalhost}
              label="Allow localhost"
              onChange={(allowLocalhost) => void updateSettings({ browser: { allowLocalhost } })}
            />
          }
        />

        <SettingRow
          title={isZh ? "继承应用网络代理设置" : "Use application proxy settings"}
          description={
            isZh
              ? "托管模式启动 Chromium 时自动传入「应用设置 → 网络与代理」的直连或自定义代理参数"
              : "Forward System / Direct / Custom proxy rules to managed Chromium launches"
          }
          control={
            <ToggleSwitch
              checked={b.useSystemProxy}
              label="Use app proxy"
              onChange={(useSystemProxy) => void updateSettings({ browser: { useSystemProxy } })}
            />
          }
        />

        <SettingRow
          title={isZh ? "页面操作默认超时时间" : "Action timeout"}
          control={
            <SelectControl<string>
              value={String(b.timeoutMs)}
              onChange={(val) => void updateSettings({ browser: { timeoutMs: Number(val) } })}
              options={[
                { value: "5000", label: "5s" },
                { value: "15000", label: "15s" },
                { value: "30000", label: "30s" },
                { value: "60000", label: "60s" }
              ]}
            />
          }
        />

        <div className="grid gap-3 px-4 py-3.5 sm:grid-cols-2">
          <div className="space-y-1.5">
            <label className="text-[12px] font-medium text-[var(--text-primary)]">
              {isZh ? "允许域名白名单（每行一条，支持 *.example.com）" : "Allowed domains (one per line)"}
            </label>
            <textarea
              rows={3}
              data-testid="browser-allowed-domains-input"
              value={allowedDomainsDraft}
              onChange={(e) => setAllowedDomainsDraft(e.target.value)}
              placeholder={"github.com\n*.docs.dev"}
              className="w-full rounded-lg border border-[var(--border-strong)]/80 bg-[var(--bg-input)] px-3 py-2 font-mono text-[11.5px] text-[var(--text-primary)] outline-none transition-all focus:border-[var(--accent-primary)] focus:ring-2 focus:ring-[var(--accent-soft)]"
            />
          </div>

          <div className="space-y-1.5">
            <label className="text-[12px] font-medium text-[var(--text-primary)]">
              {isZh ? "禁止访问黑名单（每行一条）" : "Blocked domains (one per line)"}
            </label>
            <textarea
              rows={3}
              data-testid="browser-blocked-domains-input"
              value={blockedDomainsDraft}
              onChange={(e) => setBlockedDomainsDraft(e.target.value)}
              placeholder={"ads.example.com\n*.internal.corp"}
              className="w-full rounded-lg border border-[var(--border-strong)]/80 bg-[var(--bg-input)] px-3 py-2 font-mono text-[11.5px] text-[var(--text-primary)] outline-none transition-all focus:border-[var(--accent-primary)] focus:ring-2 focus:ring-[var(--accent-soft)]"
            />
          </div>
        </div>
      </SettingSection>
    </div>
  );
};
