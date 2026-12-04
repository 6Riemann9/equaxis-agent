import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  ChevronDown,
  CornerDownLeft,
  ExternalLink,
  Globe,
  Monitor,
  Play,
  Radar,
  RefreshCw,
  Send,
  Settings,
  Smartphone,
  Sparkles,
  Square,
  Tablet,
  TerminalSquare,
  Trash2,
  X
} from "lucide-react";
import { getDesktopClient } from "../lib/client";
import { pickPreviewDevScripts } from "../lib/mini-pane-layout";
import { useDesktopStore } from "../store/useDesktopStore";

export interface AppPreviewPaneProps {
  compact?: boolean;
  onRestore?: () => void;
}

type ViewportKind = "desktop" | "tablet" | "mobile";

const VIEWPORT_WIDTHS: Record<ViewportKind, string> = {
  desktop: "100%",
  tablet: "768px",
  mobile: "390px"
};

export const AppPreviewPane: React.FC<AppPreviewPaneProps> = ({ compact = false, onRestore }) => {
  const locale = useDesktopStore((s) => s.locale);
  const cwd = useDesktopStore((s) => s.cwd);
  const previewState = useDesktopStore((s) => s.previewState);
  const startPreview = useDesktopStore((s) => s.startPreview);
  const stopPreview = useDesktopStore((s) => s.stopPreview);
  const openPreviewTarget = useDesktopStore((s) => s.openPreviewTarget);
  const setPreviewState = useDesktopStore((s) => s.setPreviewState);
  const sendPrompt = useDesktopStore((s) => s.sendPrompt);
  const openSettingsAt = useDesktopStore((s) => s.openSettingsAt);
  const browserMode = useDesktopStore((s) => s.settings.browser.mode);

  const isZh = locale === "zh";
  const scripts = previewState?.scripts ?? [];
  const rawLogs = previewState?.logs ?? [];

  const [selectedScript, setSelectedScript] = useState<string>(scripts[0]?.name ?? "dev");
  const [viewport, setViewport] = useState<ViewportKind>("desktop");
  const [reloadEpoch, setReloadEpoch] = useState(0);
  const [menuOpen, setMenuOpen] = useState(false);
  const [showLogs, setShowLogs] = useState(false);
  const [clearedLogCount, setClearedLogCount] = useState(0);
  const [detecting, setDetecting] = useState(false);
  const [inspecting, setInspecting] = useState(false);
  const [miniScale, setMiniScale] = useState(284 / 960);
  const [addressInput, setAddressInput] = useState(previewState?.url ?? "");
  const [navigating, setNavigating] = useState(false);
  const [addressError, setAddressError] = useState<string | null>(null);

  const menuRef = useRef<HTMLDivElement>(null);
  const miniPreviewBoxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setAddressInput(previewState?.url ?? "");
    setAddressError(null);
  }, [previewState?.url, previewState?.targetPath]);

  useEffect(() => {
    if (previewState?.scriptName) {
      setSelectedScript(previewState.scriptName);
    } else if (scripts.length > 0 && !scripts.some((item) => item.name === selectedScript)) {
      setSelectedScript(scripts[0].name);
    }
  }, [previewState?.scriptName, scripts, selectedScript]);

  useEffect(() => {
    if (rawLogs.length < clearedLogCount) {
      setClearedLogCount(0);
    }
  }, [rawLogs.length, clearedLogCount]);

  useEffect(() => {
    if (!menuOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [menuOpen]);

  const visibleLogs = useMemo(
    () => rawLogs.slice(Math.min(clearedLogCount, rawLogs.length)),
    [rawLogs, clearedLogCount]
  );

  const status = previewState?.status ?? "stopped";
  const isRunning = status === "running";
  const isStarting = status === "starting";
  const hasUrl = Boolean(previewState?.url);

  useEffect(() => {
    if (!compact || !isRunning || !hasUrl) return;
    const el = miniPreviewBoxRef.current;
    if (!el) return;
    const syncScale = () => {
      const w = el.getBoundingClientRect().width;
      if (w > 0) {
        setMiniScale(Math.max(0.2, Math.min(1, w / 960)));
      }
    };
    syncScale();
    const ro = new ResizeObserver(syncScale);
    ro.observe(el);
    return () => ro.disconnect();
  }, [compact, isRunning, hasUrl]);

  const handleDetectServer = async () => {
    if (!cwd || detecting) return;
    setDetecting(true);
    try {
      const next = await getDesktopClient().previewState({ cwd });
      setPreviewState(next);
    } finally {
      setDetecting(false);
    }
  };

  const handleStart = async (scriptOverride?: string) => {
    const targetScript = scriptOverride || selectedScript || scripts[0]?.name || "dev";
    setSelectedScript(targetScript);
    setAddressError(null);
    await startPreview(targetScript);
  };

  const handleNavigateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const target = addressInput.trim();
    if (!target || navigating || !cwd) return;
    setNavigating(true);
    setAddressError(null);
    try {
      await openPreviewTarget(target, { focusPane: false });
    } catch (err) {
      setAddressError(err instanceof Error ? err.message : String(err));
    } finally {
      setNavigating(false);
    }
  };

  const handleFeedLogs = async () => {
    const recent = visibleLogs.slice(-25);
    if (recent.length === 0) return;
    const formatted = recent.map((entry) => `[${entry.stream}] ${entry.text}`).join("\n");
    const prompt = isZh
      ? `请结合以下本地预览服务的最近输出，诊断异常或确认运行状态：\n\n\`\`\`\n${formatted}\n\`\`\``
      : `Review the recent preview server logs below and diagnose any issue or verify status:\n\n\`\`\`\n${formatted}\n\`\`\``;
    await sendPrompt(prompt);
  };

  const handleAgentInspect = async () => {
    const url = previewState?.url;
    if (!url || inspecting) return;
    setInspecting(true);
    try {
      const errorLogs = visibleLogs
        .filter(
          (entry) =>
            entry.stream === "stderr" ||
            /\b(error|exception|uncaught|failed|fatal)\b/i.test(entry.text)
        )
        .slice(-20);
      const recentLogs = errorLogs.length > 0 ? errorLogs : visibleLogs.slice(-15);
      const formatted = recentLogs.map((entry) => `[${entry.stream}] ${entry.text}`).join("\n");
      const logsSection = formatted
        ? isZh
          ? `\n\n最近预览控制台/服务输出：\n\`\`\`\n${formatted}\n\`\`\``
          : `\n\nRecent preview console/server logs:\n\`\`\`\n${formatted}\n\`\`\``
        : "";
      const prompt = isZh
        ? `请对当前运行中的本地预览页面进行自检：调用 \`browser_action(action: "inspect_preview", url: ${JSON.stringify(url)}, includeScreenshot: true)\` 收集 DOM 快照、控制台报错、失败网络请求与页面截图，结合以下控制台日志分析问题根因并自动修复，修复后再次自检确认。${logsSection}`
        : `Please run an automated preview self-check: call \`browser_action(action: "inspect_preview", url: ${JSON.stringify(url)}, includeScreenshot: true)\` to inspect DOM snapshot, console errors/warnings, failed network requests, and screenshot, correlate with the recent logs below, fix any root causes automatically, and re-verify.${logsSection}`;
      await sendPrompt(prompt);
    } finally {
      setInspecting(false);
    }
  };

  if (compact) {
    if (isRunning && previewState?.url) {
      return (
        <div className="flex h-full flex-col overflow-hidden">
          <div className="flex h-6 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)]/70 bg-[var(--bg-surface)]/55 px-2.5 text-[10.5px]">
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--status-ok)]" />
              <span className="truncate font-mono text-[var(--text-secondary)]">
                {previewState.targetPath || previewState.url}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={() => setReloadEpoch((v) => v + 1)}
                title={isZh ? "刷新预览" : "Reload preview"}
                className="flex h-5 w-5 items-center justify-center rounded text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <RefreshCw className="h-3 w-3" />
              </button>
              <button
                type="button"
                onClick={() => void getDesktopClient().openExternal?.(previewState.url!)}
                title={isZh ? "浏览器打开" : "Open external"}
                className="flex h-5 w-5 items-center justify-center rounded text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <ExternalLink className="h-3 w-3" />
              </button>
              {onRestore && (
                <button
                  type="button"
                  onClick={onRestore}
                  className="pl-0.5 text-[10.5px] text-[var(--accent-primary)] hover:underline"
                >
                  {isZh ? "展开" : "Expand"}
                </button>
              )}
            </div>
          </div>
          <div ref={miniPreviewBoxRef} className="relative min-h-0 flex-1 overflow-hidden bg-white">
            <iframe
              key={`compact-${previewState.url}-${previewState.revision ?? 0}-${reloadEpoch}`}
              src={previewState.url}
              title="App Preview Mini"
              style={{
                width: 960,
                height: 580,
                transform: `scale(${miniScale})`,
                transformOrigin: "top left"
              }}
              className="pointer-events-none border-0 bg-white"
              sandbox="allow-scripts allow-forms allow-same-origin allow-popups"
            />
          </div>
        </div>
      );
    }

    const devScripts = pickPreviewDevScripts(scripts);
    const primaryScript = devScripts[0] ?? null;
    const stderrCount = rawLogs.filter((entry) => entry.stream === "stderr").length;

    return (
      <div className="flex h-full items-center justify-between gap-2.5 px-3 py-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--accent-primary)]">
            <Globe className="h-4 w-4" />
          </div>
          <div className="min-w-0">
            <div className="truncate text-[11.5px] font-medium text-[var(--text-primary)]">
              {previewState?.targetPath || previewState?.url || (isZh ? "尚未启动预览服务" : "Preview idle")}
            </div>
            <div className="mt-0.5 flex items-center gap-1.5 truncate text-[10.5px] text-[var(--text-muted)]">
              <span className="truncate">
                {isStarting
                  ? isZh
                    ? "正在启动服务..."
                    : "Starting server..."
                  : status === "error"
                    ? isZh
                      ? "服务启动失败"
                      : "Server error"
                    : primaryScript
                      ? isZh
                        ? `可执行 ${primaryScript.name}`
                        : `Ready: ${primaryScript.name}`
                      : isZh
                        ? "未发现开发服务脚本"
                        : "No dev script found"}
              </span>
              {stderrCount > 0 && (
                <span className="inline-flex shrink-0 items-center gap-1 rounded bg-[var(--status-danger-soft)] px-1 py-0.2 font-mono text-[9.5px] text-[var(--status-danger)]">
                  {stderrCount} err
                </span>
              )}
            </div>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {primaryScript && !isStarting ? (
            <button
              type="button"
              onClick={() => void handleStart(primaryScript.name)}
              className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--accent-primary)]/45 bg-[var(--accent-soft)] px-2 py-1 text-[10.5px] font-medium text-[var(--accent-primary)] transition-colors hover:bg-[var(--accent-primary)]/20"
            >
              <Play className="h-2.5 w-2.5 fill-current" />
              <span>{isZh ? `启动 ${primaryScript.name}` : `Run ${primaryScript.name}`}</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void handleDetectServer()}
              disabled={detecting || !cwd}
              title={isZh ? "检测端口服务" : "Detect server"}
              className="flex h-6 w-6 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:opacity-40"
            >
              <Radar className="h-3 w-3" />
            </button>
          )}
          {onRestore && (
            <button
              type="button"
              onClick={onRestore}
              className="shrink-0 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[10.5px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
            >
              {isZh ? "展开" : "Open"}
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col overflow-hidden bg-[var(--bg-canvas)]">
      {/* Compact Browser-Style Control Bar */}
      <div className="flex shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-2.5 py-1.5">
        {/* Globe Options Dropdown */}
        <div ref={menuRef} className="relative shrink-0">
          <button
            type="button"
            data-testid="preview-globe-menu-btn"
            onClick={() => setMenuOpen((prev) => !prev)}
            title={isZh ? "预览选项与服务脚本" : "Preview options and scripts"}
            className="flex h-7 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-xs text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
          >
            <Globe className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
            <ChevronDown className="h-3 w-3 opacity-75" />
          </button>

          {menuOpen ? (
            <div
              data-testid="preview-globe-menu"
              style={{ boxShadow: "var(--shadow-popover)" }}
              className="eq-modal-enter absolute left-0 top-8 z-40 w-60 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-1.5"
            >
              {scripts.length > 0 ? (
                <>
                  <div className="px-2 py-1 text-[10.5px] font-medium text-[var(--text-muted)]">
                    {isZh ? "启动脚本" : "Dev script"}
                  </div>
                  <div className="max-h-36 overflow-y-auto">
                    {scripts.map((item) => {
                      const active = selectedScript === item.name;
                      return (
                        <button
                          key={item.name}
                          type="button"
                          onClick={() => {
                            setSelectedScript(item.name);
                            setMenuOpen(false);
                            if (isRunning) {
                              void handleStart(item.name);
                            }
                          }}
                          className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)]"
                        >
                          <div className="min-w-0">
                            <div className="truncate font-medium">{item.name}</div>
                            <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                              {item.command}
                            </div>
                          </div>
                          {active ? (
                            <Check className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]" />
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                  <div className="my-1 h-px bg-[var(--border-subtle)]" />
                </>
              ) : null}

              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  void handleDetectServer();
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)]"
              >
                <Radar className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                <span>{isZh ? "检测开发服务器" : "Detect dev server"}</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setShowLogs((prev) => !prev);
                  setMenuOpen(false);
                }}
                className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-xs text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)]"
              >
                <span className="flex items-center gap-2">
                  <TerminalSquare className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                  <span>{isZh ? "显示输出日志" : "Show logs"}</span>
                </span>
                {showLogs ? <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" /> : null}
              </button>

              <button
                type="button"
                onClick={() => {
                  setClearedLogCount(rawLogs.length);
                  setMenuOpen(false);
                }}
                disabled={visibleLogs.length === 0}
                className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)] disabled:opacity-40"
              >
                <Trash2 className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                <span>{isZh ? "清空日志视图" : "Clear visible logs"}</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  if (previewState?.url) {
                    void getDesktopClient().openExternal?.(previewState.url);
                  }
                }}
                disabled={!hasUrl}
                className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)] disabled:opacity-40"
              >
                <ExternalLink className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                <span>{isZh ? "在外部浏览器中打开" : "Open in external browser"}</span>
              </button>

              <div className="my-1 h-px bg-[var(--border-subtle)]" />

              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  openSettingsAt("code");
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)]"
              >
                <Settings className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                <span>{isZh ? "更多设置..." : "More settings"}</span>
              </button>
            </div>
          ) : null}
        </div>

        {/* Address Bar Pill */}
        <form
          onSubmit={(e) => void handleNavigateSubmit(e)}
          className="flex h-7 min-w-0 flex-1 items-center gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs focus-within:border-[var(--accent-primary)]/60"
        >
          <span
            className={`h-2 w-2 shrink-0 rounded-full ${
              isRunning
                ? "bg-[var(--accent-primary)]"
                : isStarting || navigating
                  ? "animate-pulse bg-[var(--status-warn)]"
                  : status === "error" || addressError
                    ? "bg-[var(--status-danger)]"
                    : "bg-[var(--text-muted)]/50"
            }`}
          />
          <input
            type="text"
            data-testid="preview-address-input"
            value={addressInput}
            onChange={(e) => {
              setAddressInput(e.target.value);
              if (addressError) setAddressError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setAddressInput(previewState?.url ?? "");
                setAddressError(null);
                e.currentTarget.blur();
              }
            }}
            disabled={!cwd || navigating}
            placeholder={
              isZh
                ? "输入 localhost 地址或本地 HTML 路径（如 snake.html）..."
                : "Enter localhost URL or local HTML path (e.g. snake.html)..."
            }
            className="min-w-0 flex-1 bg-transparent font-mono text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
          />
          {previewState?.mode === "static" && previewState?.targetPath ? (
            <span
              title={previewState.targetPath}
              className="hidden max-w-[140px] shrink-0 truncate rounded bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--accent-primary)] md:inline"
            >
              {previewState.targetPath}
            </span>
          ) : null}
          <button
            type="submit"
            data-testid="preview-address-go-btn"
            disabled={!addressInput.trim() || navigating || !cwd}
            title={isZh ? "打开地址或本地文件" : "Open URL or local file"}
            className="shrink-0 rounded p-0.5 text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--accent-primary)] disabled:opacity-35"
          >
            <CornerDownLeft className="h-3 w-3" />
          </button>
          {previewState?.url ? (
            <button
              type="button"
              onClick={() => void getDesktopClient().openExternal?.(previewState.url!)}
              title={isZh ? "在系统浏览器中打开" : "Open externally"}
              className="shrink-0 rounded p-0.5 text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <ExternalLink className="h-3 w-3" />
            </button>
          ) : null}
        </form>

        {/* Right Controls: Start/Stop, Viewport, Refresh, Feed Logs */}
        <div className="flex shrink-0 items-center gap-1">
          {isRunning || isStarting ? (
            <button
              type="button"
              onClick={() => void stopPreview()}
              title={isZh ? "停止预览服务" : "Stop dev server"}
              className="flex h-7 items-center gap-1 rounded-md border border-[var(--status-danger)]/30 bg-[var(--status-danger-soft)] px-2 text-[11px] font-medium text-[var(--status-danger)] transition hover:bg-[var(--status-danger)]/20"
            >
              <Square className="h-3 w-3 fill-current" />
              <span className="hidden sm:inline">{isZh ? "停止" : "Stop"}</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void handleStart()}
              disabled={scripts.length === 0}
              title={isZh ? "启动预览服务" : "Start dev server"}
              className="flex h-7 items-center gap-1 rounded-md border border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] px-2 text-[11px] font-medium text-[var(--accent-primary)] transition hover:bg-[var(--accent-primary)]/20 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Play className="h-3 w-3 fill-current" />
              <span className="hidden sm:inline">{isZh ? "启动" : "Start"}</span>
            </button>
          )}

          <div className="flex h-7 items-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-0.5">
            {(
              [
                { id: "desktop", icon: Monitor, label: isZh ? "桌面端" : "Desktop" },
                { id: "tablet", icon: Tablet, label: isZh ? "平板" : "Tablet" },
                { id: "mobile", icon: Smartphone, label: isZh ? "移动端" : "Mobile" }
              ] as const
            ).map(({ id, icon: Icon, label }) => (
              <button
                key={id}
                type="button"
                onClick={() => setViewport(id)}
                title={label}
                className={`rounded p-1 transition ${
                  viewport === id
                    ? "bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => setReloadEpoch((v) => v + 1)}
            disabled={!hasUrl}
            title={isZh ? "刷新预览视图" : "Reload preview"}
            className="flex h-7 w-7 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:opacity-40"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            onClick={() => void handleFeedLogs()}
            disabled={visibleLogs.length === 0}
            title={isZh ? "发送最近日志给 Agent 排查" : "Send logs to Agent"}
            className="flex h-7 w-7 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--accent-primary)] disabled:opacity-40"
          >
            <Send className="h-3.5 w-3.5" />
          </button>

          {isRunning && previewState?.url ? (
            <button
              type="button"
              data-testid="preview-agent-inspect-btn"
              onClick={() => void handleAgentInspect()}
              disabled={inspecting}
              title={
                isZh
                  ? "引导 Agent 通过 CDP 观测预览页面并联合控制台报错自动修复"
                  : "Ask Agent to inspect preview via CDP and auto-fix issues"
              }
              className="flex h-7 items-center gap-1 whitespace-nowrap rounded-md border border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] px-2 text-[11px] font-medium text-[var(--accent-primary)] transition hover:bg-[var(--accent-primary)]/20 disabled:opacity-40"
            >
              <Sparkles className="h-3 w-3 shrink-0" />
              <span>{isZh ? "Agent 自检" : "Agent Inspect"}</span>
            </button>
          ) : null}

          <button
            type="button"
            data-testid="preview-browser-btn"
            onClick={() => {
              if (hasUrl && previewState?.url && browserMode !== "disabled") {
                void getDesktopClient()
                  .browserNavigate({ url: previewState.url })
                  .catch(() => openSettingsAt("browser"));
              } else {
                openSettingsAt("browser");
              }
            }}
            title={
              hasUrl && browserMode !== "disabled"
                ? isZh
                  ? "在 Equaxis 托管/CDP 浏览器中打开预览页"
                  : "Open preview URL in Equaxis Browser"
                : isZh
                  ? "配置托管浏览器与 CDP 设置"
                  : "Configure Browser Settings"
            }
            className="flex h-7 w-7 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--accent-primary)]"
          >
            <Globe className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {addressError ? (
        <div
          data-testid="preview-address-error"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--status-danger)]/30 bg-[var(--status-danger-soft)] px-3 py-1.5 text-[11px] text-[var(--status-danger)]"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">{addressError}</span>
          </span>
          <button
            type="button"
            onClick={() => setAddressError(null)}
            className="shrink-0 rounded p-0.5 hover:bg-[var(--status-danger)]/20"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      ) : null}

      {/* Main Preview Canvas or Empty State */}
      <div className="relative flex min-h-0 flex-1 flex-col items-center justify-center overflow-auto bg-[var(--bg-canvas)] p-3">
        {isRunning && previewState?.url ? (
          <div
            style={{ width: VIEWPORT_WIDTHS[viewport], maxWidth: "100%" }}
            className="h-full overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-white shadow-lg transition-all duration-200"
          >
            <iframe
              key={`${previewState.url}-${previewState.revision ?? 0}-${reloadEpoch}`}
              src={previewState.url}
              title="App Live Preview"
              className="h-full w-full border-0 bg-white"
              sandbox="allow-scripts allow-forms allow-same-origin allow-popups"
            />
          </div>
        ) : (
          <div className="mx-auto flex max-w-sm flex-col items-center text-center">
            <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--accent-primary)]">
              <Globe className="h-5 w-5" />
            </div>
            <h3 className="text-sm font-semibold text-[var(--text-primary)]">
              {isZh ? "预览你的应用" : "Preview your app"}
            </h3>
            <p className="mt-1 text-xs leading-relaxed text-[var(--text-muted)]">
              {isZh
                ? "启动开发服务器，或在上方地址栏输入 localhost 地址 / 本地 HTML 文件路径预览"
                : "Start a dev server, or enter a localhost URL / local HTML path above"}
            </p>

            {status === "error" && previewState?.error ? (
              <div className="mt-3 w-full rounded-lg border border-[var(--status-danger)]/30 bg-[var(--status-danger-soft)] px-3 py-2 text-left text-[11px] text-[var(--status-danger)]">
                <div className="font-medium">{previewState.error}</div>
                {rawLogs.length > 0 && !showLogs ? (
                  <button
                    type="button"
                    onClick={() => setShowLogs(true)}
                    className="mt-1 text-[var(--accent-primary)] underline underline-offset-2"
                  >
                    {isZh ? "展开输出日志查看详情" : "Show logs"}
                  </button>
                ) : null}
              </div>
            ) : null}

            <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
              {scripts.length > 0 && !isStarting ? (
                <button
                  type="button"
                  onClick={() => void handleStart()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3 py-1.5 text-xs font-medium text-[var(--accent-ink)] transition hover:bg-[var(--accent-hover)]"
                >
                  <Play className="h-3.5 w-3.5 fill-current" />
                  <span>{isZh ? `启动 ${selectedScript}` : `Start ${selectedScript}`}</span>
                </button>
              ) : null}
              <button
                type="button"
                data-testid="preview-detect-server-btn"
                onClick={() => void handleDetectServer()}
                disabled={detecting}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
              >
                <Radar className={`h-3.5 w-3.5 text-[var(--accent-primary)] ${detecting ? "animate-spin" : ""}`} />
                <span>
                  {detecting
                    ? isZh
                      ? "正在检测..."
                      : "Detecting..."
                    : isZh
                      ? "检测开发服务器"
                      : "Detect dev server"}
                </span>
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Collapsible Output Logs Drawer (collapsed by default) */}
      {showLogs ? (
        <div
          data-testid="preview-logs-drawer"
          className="flex h-36 shrink-0 flex-col border-t border-[var(--border-subtle)] bg-[var(--bg-chrome)]"
        >
          <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-3 py-1 text-[11px] text-[var(--text-muted)]">
            <span className="font-medium text-[var(--text-secondary)]">
              {isZh ? `服务输出日志 (${visibleLogs.length})` : `Server logs (${visibleLogs.length})`}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setClearedLogCount(rawLogs.length)}
                className="hover:text-[var(--text-primary)]"
              >
                {isZh ? "清空视图" : "Clear"}
              </button>
              <button
                type="button"
                onClick={() => setShowLogs(false)}
                className="hover:text-[var(--text-primary)]"
              >
                {isZh ? "收起" : "Hide"}
              </button>
            </div>
          </div>
          <div className="flex-1 overflow-y-auto px-3 py-2 font-mono text-[11px] leading-relaxed">
            {visibleLogs.length === 0 ? (
              <div className="text-[var(--text-muted)]">
                {isZh ? "暂无预览服务日志输出" : "No server log output yet"}
              </div>
            ) : (
              visibleLogs.map((entry) => (
                <div
                  key={entry.id}
                  className={
                    entry.stream === "stderr"
                      ? "text-[var(--status-danger)]"
                      : entry.stream === "system"
                        ? "text-[var(--accent-primary)]"
                        : "text-[var(--text-secondary)]"
                  }
                >
                  {entry.text}
                </div>
              ))
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
};
