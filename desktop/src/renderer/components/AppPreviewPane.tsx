import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle, ChevronDown, CornerDownLeft, Globe, Play,
  Send, ShieldCheck, Sparkles, Square, X
} from "lucide-react";
import { getDesktopClient } from "../lib/client";
import { EqIcon } from "./EquaxisIcons";
import { useT } from "../lib/i18n";
import { normalizeMcpAppResource, type McpAppResourceInput } from "../lib/mcp-apps";
import { useDesktopStore } from "../store/useDesktopStore";
import { PaneErrorBoundary } from "./ui/PaneErrorBoundary";
import {
  VIEWPORT_OPTIONS, VIEWPORT_WIDTHS,
  type McpAppSourceKind, type PreviewSurfaceMode, type ViewportKind
} from "./preview/preview-constants";
import { PreviewCompactView } from "./preview/PreviewCompactView";
import { PreviewGlobeMenu } from "./preview/PreviewGlobeMenu";
import { PreviewLogsDrawer } from "./preview/PreviewLogsDrawer";
import { PreviewMcpEventsDrawer } from "./preview/PreviewMcpEventsDrawer";
import { PreviewMcpSourceBar } from "./preview/PreviewMcpSourceBar";
import { PreviewMcpToolbar } from "./preview/PreviewMcpToolbar";
import { PreviewWebEmptyState } from "./preview/PreviewWebEmptyState";
import { useMcpAppPreviewState } from "./preview/useMcpAppPreviewState";

// 仅在用户或会话切换到 MCP App 沙箱模式时按需加载沙箱组件
const McpAppSandboxView = React.lazy(() =>
  import("./McpAppSandboxView").then((m) => ({ default: m.McpAppSandboxView }))
);

export interface AppPreviewPaneProps {
  compact?: boolean;
  onRestore?: () => void;
}

export const AppPreviewPane: React.FC<AppPreviewPaneProps> = ({ compact = false, onRestore }) => {
  const t = useT();
  const locale = t.locale;
  const theme = useDesktopStore((s) => s.theme);
  const cwd = useDesktopStore((s) => s.cwd);
  const previewState = useDesktopStore((s) => s.previewState);
  const activePreviewMcpApp = useDesktopStore((s) => s.activePreviewMcpApp);
  const clearPreviewMcpApp = useDesktopStore((s) => s.clearPreviewMcpApp);
  const startPreview = useDesktopStore((s) => s.startPreview);
  const stopPreview = useDesktopStore((s) => s.stopPreview);
  const openPreviewTarget = useDesktopStore((s) => s.openPreviewTarget);
  const setPreviewState = useDesktopStore((s) => s.setPreviewState);
  const sendPrompt = useDesktopStore((s) => s.sendPrompt);
  const openSettingsAt = useDesktopStore((s) => s.openSettingsAt);
  const browserMode = useDesktopStore((s) => s.settings.browser.mode);

  const scripts = useMemo(() => previewState?.scripts ?? [], [previewState?.scripts]);
  const rawLogs = useMemo(() => previewState?.logs ?? [], [previewState?.logs]);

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

  // MCP App 沙箱模式本地状态（与原有 Web/Dev Server 预览完全正交）
  const [surfaceMode, setSurfaceMode] = useState<PreviewSurfaceMode>("web");
  const [mcpSourceKind, setMcpSourceKind] = useState<McpAppSourceKind>("sample");
  const selectCustomMcpSource = useCallback(() => setMcpSourceKind("custom"), []);
  const {
    setSelectedSampleId,
    customUri,
    setCustomUri,
    customMimeChoice,
    setCustomMimeChoice,
    customMimeText,
    setCustomMimeText,
    customHtml,
    setCustomHtml,
    customEditorExpanded,
    setCustomEditorExpanded,
    showMcpEvents,
    setShowMcpEvents,
    mcpEvents,
    clearMcpEvents,
    activeSample,
    draftCustomValidation,
    activeMcpResource,
    handleMcpBridgeMessage,
    handleApplyCustomMcpResource,
    handleCloneSampleToCustom,
    applyNormalizedExternalMcpApp
  } = useMcpAppPreviewState({
    locale,
    mcpSourceKind,
    onSelectCustomSource: selectCustomMcpSource
  });

  const menuRef = useRef<HTMLDivElement>(null);
  const menuPanelRef = useRef<HTMLDivElement>(null);
  const miniPreviewBoxRef = useRef<HTMLDivElement>(null);
  const [menuAnchorPos, setMenuAnchorPos] = useState<{ left: number; top: number } | null>(null);
  const prevPreviewMcpAppRef = useRef<McpAppResourceInput | null>(null);

  // 监听来自会话流工具卡片展开的 MCP App（ui://）资源，自动切换至沙箱自定义视图渲染
  useEffect(() => {
    if (!activePreviewMcpApp) {
      prevPreviewMcpAppRef.current = null;
      return;
    }
    const normalizedResource = normalizeMcpAppResource(activePreviewMcpApp);
    if (!normalizedResource) {
      return;
    }

    setSurfaceMode("mcp-app");
    setMcpSourceKind("custom");
    applyNormalizedExternalMcpApp(normalizedResource);
    if (prevPreviewMcpAppRef.current !== null) {
      setReloadEpoch((v) => v + 1);
    }
    prevPreviewMcpAppRef.current = activePreviewMcpApp;
  }, [activePreviewMcpApp, applyNormalizedExternalMcpApp]);

  useEffect(() => {
    setAddressError(null);
    setClearedLogCount(0);
    setMenuOpen(false);
    setDetecting(false);
    setInspecting(false);
    setNavigating(false);
  }, [cwd]);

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
      const target = event.target as Node;
      if (
        (!menuRef.current || !menuRef.current.contains(target)) &&
        (!menuPanelRef.current || !menuPanelRef.current.contains(target))
      ) {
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
    const targetCwd = cwd;
    if (!targetCwd || detecting) return;
    setDetecting(true);
    try {
      const next = await getDesktopClient().previewState({ cwd: targetCwd });
      const current = useDesktopStore.getState().cwd;
      const sameCwd =
        current === targetCwd ||
        (/^[A-Za-z]:[\\/]/.test(current) && current.toLowerCase() === targetCwd.toLowerCase());
      if (sameCwd) setPreviewState(next);
    } catch (err) {
      setAddressError(err instanceof Error ? err.message : String(err));
    } finally {
      setDetecting(false);
    }
  };

  const handleStart = async (scriptOverride?: string) => {
    const targetScript = scriptOverride || selectedScript || scripts[0]?.name || "dev";
    setSelectedScript(targetScript);
    setAddressError(null);
    try {
      await startPreview(targetScript);
    } catch (err) {
      setAddressError(err instanceof Error ? err.message : String(err));
    }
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
    try {
      await sendPrompt(t("preview.feedLogsPrompt", { logs: formatted }));
    } catch (err) {
      setAddressError(err instanceof Error ? err.message : String(err));
    }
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
      const logsSection = formatted ? t("preview.inspectLogsSection", { logs: formatted }) : "";
      const prompt = t("preview.inspectPrompt", { urlJson: JSON.stringify(url), logsSection });
      await sendPrompt(prompt);
    } catch (err) {
      setAddressError(err instanceof Error ? err.message : String(err));
    } finally {
      setInspecting(false);
    }
  };

  if (compact) {
    return (
      <PreviewCompactView
        cwd={cwd}
        previewState={previewState}
        scripts={scripts}
        rawLogs={rawLogs}
        activePreviewMcpApp={activePreviewMcpApp}
        isRunning={isRunning}
        isStarting={isStarting}
        status={status}
        reloadEpoch={reloadEpoch}
        miniScale={miniScale}
        detecting={detecting}
        miniPreviewBoxRef={miniPreviewBoxRef}
        onReload={() => setReloadEpoch((v) => v + 1)}
        onStart={(scriptName) => void handleStart(scriptName)}
        onDetectServer={() => void handleDetectServer()}
        onRestore={onRestore}
      />
    );
  }

  const viewportSwitcher = (
    <div className="flex h-7 max-w-full shrink-0 items-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-0.5">
      {VIEWPORT_OPTIONS.map(({ id, icon: Icon, labelKey }) => (
        <button
          key={id}
          type="button"
          onClick={() => setViewport(id)}
          title={t(labelKey)}
          aria-label={t(labelKey)}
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
  );

  return (
    <div className="@container flex h-full flex-col overflow-hidden min-w-0 bg-[var(--bg-canvas)]">
      {/* Compact Browser-Style Control Bar */}
      <div className="flex shrink-0 flex-wrap items-center min-w-0 gap-x-1.5 gap-y-1.5 overflow-hidden border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-2 py-1.5 @[320px]:px-2.5">
        <div ref={menuRef} className="relative order-1 shrink-0">
          <button
            type="button"
            data-testid="preview-globe-menu-btn"
            onClick={() => {
              const next = !menuOpen;
              if (next && typeof window !== "undefined") {
                const rect = menuRef.current?.getBoundingClientRect();
                if (rect) {
                  setMenuAnchorPos({
                    left: Math.max(8, Math.min(rect.left, window.innerWidth - 256)),
                    top: Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - 160))
                  });
                }
              }
              setMenuOpen(next);
            }}
            title={t("preview.globeMenuTitle")}
            aria-label={t("preview.globeMenuTitle")}
            className="flex h-7 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-xs text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
          >
            <Globe className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
            <ChevronDown className="h-3 w-3 opacity-75" />
          </button>

          {menuOpen ? (
            <PreviewGlobeMenu
              scripts={scripts}
              selectedScript={selectedScript}
              isRunning={isRunning}
              showLogs={showLogs}
              hasVisibleLogs={visibleLogs.length > 0}
              hasUrl={hasUrl}
              previewUrl={previewState?.url}
              surfaceMode={surfaceMode}
              anchorPos={menuAnchorPos}
              menuPanelRef={menuPanelRef}
              onSelectScript={(name) => {
                setSelectedScript(name);
                if (isRunning) void handleStart(name);
              }}
              onDetectServer={() => void handleDetectServer()}
              onToggleLogs={() => setShowLogs((prev) => !prev)}
              onClearLogs={() => setClearedLogCount(rawLogs.length)}
              onToggleSurfaceMode={() => {
                const nextMode = surfaceMode === "web" ? "mcp-app" : "web";
                setSurfaceMode(nextMode);
                if (nextMode === "web" && activePreviewMcpApp) {
                  clearPreviewMcpApp?.();
                }
              }}
              onOpenSettings={() => openSettingsAt("code")}
              onCloseMenu={() => setMenuOpen(false)}
            />
          ) : null}
        </div>

        <div
          role="tablist"
          aria-label={t("preview.modeTablistLabel")}
          className="order-1 flex h-7 max-w-full min-w-0 items-center overflow-hidden rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-0.5 text-[11px]"
        >
          <button
            type="button"
            role="tab"
            aria-selected={surfaceMode === "web"}
            data-testid="preview-mode-web-btn"
            onClick={() => {
              setSurfaceMode("web");
              if (activePreviewMcpApp) clearPreviewMcpApp?.();
            }}
            className={`flex h-full items-center gap-1 whitespace-nowrap rounded px-2 font-medium transition ${
              surfaceMode === "web"
                ? "bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            <Globe className="h-3 w-3 shrink-0" />
            <span className="hidden @[500px]:inline">{t("preview.modeWebFull")}</span>
            <span className="@[500px]:hidden">{t("preview.modeWebShort")}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={surfaceMode === "mcp-app"}
            data-testid="preview-mode-mcp-app-btn"
            onClick={() => setSurfaceMode("mcp-app")}
            className={`flex h-full items-center gap-1 whitespace-nowrap rounded px-2 font-medium transition ${
              surfaceMode === "mcp-app"
                ? "bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            <ShieldCheck className="h-3 w-3 shrink-0" />
            <span className="hidden @[500px]:inline">{t("preview.modeMcpFull")}</span>
            <span className="@[500px]:hidden">MCP</span>
          </button>
        </div>

        {surfaceMode === "web" ? (
          <>
            <form
              onSubmit={(e) => void handleNavigateSubmit(e)}
              className="order-3 flex h-7 w-full min-w-0 basis-full items-center gap-1.5 overflow-hidden rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-xs focus-within:border-[var(--accent-primary)]/60 @[860px]:order-2 @[860px]:w-auto @[860px]:basis-0 @[860px]:flex-1"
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
                placeholder={t("preview.addressPlaceholder")}
                className="min-w-0 flex-1 bg-transparent font-mono text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
              />
              {previewState?.mode === "static" && previewState?.targetPath ? (
                <span
                  title={previewState.targetPath}
                  className="hidden max-w-[140px] shrink-0 truncate rounded bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--accent-primary)] @[420px]:inline"
                >
                  {previewState.targetPath}
                </span>
              ) : null}
              <button
                type="submit"
                data-testid="preview-address-go-btn"
                disabled={!addressInput.trim() || navigating || !cwd}
                title={t("preview.addressGoTitle")}
                aria-label={t("preview.addressGoTitle")}
                className="shrink-0 rounded p-0.5 text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--accent-primary)] disabled:opacity-35"
              >
                <CornerDownLeft className="h-3 w-3" />
              </button>
              {previewState?.url ? (
                <button
                  type="button"
                  onClick={() => void getDesktopClient().openExternal?.(previewState.url!)?.catch(() => undefined)}
                  title={t("preview.openExternally")}
                  aria-label={t("preview.openExternally")}
                  className="shrink-0 rounded p-0.5 text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <EqIcon name="external-link" size={12} className="h-3 w-3" />
                </button>
              ) : null}
            </form>

            <div className="order-2 ml-auto flex max-w-full min-w-0 flex-wrap items-center justify-end gap-1 @[860px]:order-3 @[860px]:ml-0">
              {isRunning || isStarting ? (
                <button
                  type="button"
                  onClick={() => void stopPreview().catch((err) => setAddressError(err instanceof Error ? err.message : String(err)))}
                  title={t("preview.stopTitle")}
                  aria-label={t("preview.stopTitle")}
                  className="flex h-7 items-center gap-1 rounded-md border border-[var(--status-danger)]/30 bg-[var(--status-danger-soft)] px-2 text-[11px] font-medium text-[var(--status-danger)] transition hover:bg-[var(--status-danger)]/20"
                >
                  <Square className="h-3 w-3 fill-current" />
                  <span className="hidden @[560px]:inline">{t("preview.stop")}</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void handleStart()}
                  disabled={scripts.length === 0}
                  title={t("preview.startTitle")}
                  aria-label={t("preview.startTitle")}
                  className="flex h-7 items-center gap-1 rounded-md border border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] px-2 text-[11px] font-medium text-[var(--accent-primary)] transition hover:bg-[var(--accent-primary)]/20 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <Play className="h-3 w-3 fill-current" />
                  <span className="hidden @[560px]:inline">{t("preview.start")}</span>
                </button>
              )}

              {viewportSwitcher}

              <button
                type="button"
                onClick={() => setReloadEpoch((v) => v + 1)}
                disabled={!hasUrl}
                title={t("preview.reloadViewTitle")}
                aria-label={t("preview.reloadViewTitle")}
                className="flex h-7 w-7 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:opacity-40"
              >
                <EqIcon name="refresh-cw" size={14} className="h-3.5 w-3.5" />
              </button>

              <button
                type="button"
                onClick={() => void handleFeedLogs()}
                disabled={visibleLogs.length === 0}
                title={t("preview.sendLogsToAgent")}
                aria-label={t("preview.sendLogsToAgent")}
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
                  title={t("preview.agentInspectTitle")}
                  aria-label={t("preview.agentInspect")}
                  className="flex h-7 items-center gap-1 whitespace-nowrap rounded-md border border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] px-2 text-[11px] font-medium text-[var(--accent-primary)] transition hover:bg-[var(--accent-primary)]/20 disabled:opacity-40"
                >
                  <Sparkles className="h-3 w-3 shrink-0" />
                  <span className="hidden @[640px]:inline">{t("preview.agentInspect")}</span>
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
                    ? t("preview.browserOpenUrlTitle")
                    : t("preview.browserSettingsTitle")
                }
                aria-label={
                  hasUrl && browserMode !== "disabled"
                    ? t("preview.browserOpenUrlTitle")
                    : t("preview.browserSettingsTitle")
                }
                className="flex h-7 w-7 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--accent-primary)]"
              >
                <Globe className="h-3.5 w-3.5" />
              </button>
            </div>
          </>
        ) : (
          <PreviewMcpToolbar
            activeUri={activeMcpResource.uri}
            viewportSwitcher={viewportSwitcher}
            showMcpEvents={showMcpEvents}
            mcpEventsCount={mcpEvents.length}
            onReload={() => setReloadEpoch((v) => v + 1)}
            onToggleEvents={() => setShowMcpEvents((prev) => !prev)}
          />
        )}
      </div>

      {surfaceMode === "web" ? (
        <>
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
                aria-label={t("preview.dismissAddressError")}
                className="shrink-0 rounded p-0.5 hover:bg-[var(--status-danger)]/20"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          ) : null}

          <div className="relative flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center overflow-auto bg-[var(--bg-canvas)] p-2 @[320px]:p-3">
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
                  sandbox="allow-scripts allow-forms allow-same-origin"
                  allow=""
                />
              </div>
            ) : (
              <PreviewWebEmptyState
                isError={status === "error"}
                errorMessage={previewState?.error}
                hasRawLogs={rawLogs.length > 0}
                showLogs={showLogs}
                hasScripts={scripts.length > 0}
                selectedScript={selectedScript}
                isStarting={isStarting}
                detecting={detecting}
                onShowLogs={() => setShowLogs(true)}
                onStart={() => void handleStart()}
                onDetectServer={() => void handleDetectServer()}
                onOpenMcpApp={() => setSurfaceMode("mcp-app")}
              />
            )}
          </div>

          {showLogs ? (
            <PreviewLogsDrawer
              visibleLogs={visibleLogs}
              onClear={() => setClearedLogCount(rawLogs.length)}
              onHide={() => setShowLogs(false)}
            />
          ) : null}
        </>
      ) : (
        <>
          <PreviewMcpSourceBar
            mcpSourceKind={mcpSourceKind}
            activeSample={activeSample}
            activePreviewMcpApp={activePreviewMcpApp}
            customEditorExpanded={customEditorExpanded}
            customUri={customUri}
            customMimeChoice={customMimeChoice}
            customMimeText={customMimeText}
            customHtml={customHtml}
            draftCustomValidation={draftCustomValidation}
            onSelectSampleKind={() => {
              setMcpSourceKind("sample");
              if (activePreviewMcpApp) clearPreviewMcpApp?.();
            }}
            onSelectCustomKind={() => setMcpSourceKind("custom")}
            onSelectSampleId={setSelectedSampleId}
            onCloneSampleToCustom={handleCloneSampleToCustom}
            onClearPreviewMcpApp={clearPreviewMcpApp}
            onToggleEditorExpanded={() => setCustomEditorExpanded((prev) => !prev)}
            onChangeCustomUri={setCustomUri}
            onChangeCustomMimeChoice={setCustomMimeChoice}
            onChangeCustomMimeText={setCustomMimeText}
            onChangeCustomHtml={setCustomHtml}
            onApplyCustom={handleApplyCustomMcpResource}
          />

          <div className="relative flex min-h-0 flex-1 flex-col items-center overflow-auto bg-[var(--bg-canvas)] p-3">
            <div
              style={{ width: VIEWPORT_WIDTHS[viewport], maxWidth: "100%" }}
              className="transition-all duration-200"
            >
              <PaneErrorBoundary paneId="mcp-app-preview" isZh={locale === "zh"} resetKey={activeMcpResource?.uri}>
                <Suspense fallback={null}>
                  <McpAppSandboxView resource={activeMcpResource} isZh={locale === "zh"} reloadEpoch={reloadEpoch} theme={theme} onBridgeMessage={handleMcpBridgeMessage} />
                </Suspense>
              </PaneErrorBoundary>
            </div>
          </div>

          {showMcpEvents ? (
            <PreviewMcpEventsDrawer
              mcpEvents={mcpEvents}
              onClear={clearMcpEvents}
              onHide={() => setShowMcpEvents(false)}
            />
          ) : null}
        </>
      )}
    </div>
  );
};
