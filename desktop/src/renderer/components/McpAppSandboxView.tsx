import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { EquaxisDesktopApi } from "@shared/protocol";
import { createTranslator, useT, type Locale } from "../lib/i18n";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Info,
  Lock,
  ShieldAlert,
  ShieldCheck,
  X
} from "lucide-react";
import {
  buildSandboxedMcpAppDocument,
  createMcpAppActionBridge,
  createMcpAppDevStateStore,
  formatMcpAppBytes,
  MCP_APP_DEFAULT_HEIGHT,
  MCP_APP_IFRAME_SANDBOX,
  MCP_APP_MAX_HEIGHT,
  MCP_APP_MIN_HEIGHT,
  MCP_APP_STRICT_CSP,
  parseMcpAppBridgeMessage,
  validateMcpAppResource,
  type McpAppActionBridgePolicy,
  type McpAppActionBridgeResult,
  type McpAppBridgeMessage,
  type McpAppDevAppState,
  type McpAppDevStateStore,
  type McpAppNotifyLevel,
  type McpAppResourceInput
} from "../lib/mcp-apps";
import { McpAppDevInspector, type McpAppPendingConfirmation } from "./McpAppDevInspector";

export interface McpAppSandboxViewProps extends Partial<{ isZh: boolean }> {
  /** 待隔离渲染的 MCP App（ui://）资源 */
  resource: McpAppResourceInput;
  /** 外部强制重载计数 */
  reloadEpoch?: number;
  /** 宿主当前主题 */
  theme?: "dark" | "light";
  /** 最小/最大高度限制（自动受 80..2400 夹紧约束） */
  minHeight?: number;
  maxHeight?: number;
  /** 紧凑模式（省略扩展安全详情栏） */
  compact?: boolean;
  /** 是否开启受控双向 mcp:action 授权桥（默认关闭，维持既有只读隔离） */
  enableActionBridge?: boolean;
  /** 是否显示开发态热重载调试面板（默认关闭） */
  devMode?: boolean;
  /** 双向授权桥策略配置 */
  bridgePolicy?: McpAppActionBridgePolicy;
  /** 可选外部开发态状态存储（便于多视图或测试注入） */
  devStateStore?: McpAppDevStateStore;
  /** 通过 nonce 与 source 双重校验后的桥接事件回调 */
  onBridgeMessage?: (message: McpAppBridgeMessage) => void;
  /** 双向动作桥执行/拦截结果回调 */
  onActionResult?: (result: McpAppActionBridgeResult) => void;
  /** 资源校验失败时的回调 */
  onValidationError?: (errors: string[]) => void;
  className?: string;
}

/** 生成绑定单次沙箱 iframe 实例的随机 nonce */
function createBridgeNonce(): string {
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 14)}`;
}

function getNoticeToneClass(level: McpAppNotifyLevel): string {
  switch (level) {
    case "success":
      return "border-[var(--status-ok)]/30 bg-[var(--status-ok-soft)] text-[var(--status-ok)]";
    case "warn":
      return "border-[var(--status-warn)]/30 bg-[var(--status-warn-soft)] text-[var(--status-warn)]";
    case "error":
      return "border-[var(--status-danger)]/30 bg-[var(--status-danger-soft)] text-[var(--status-danger)]";
    case "info":
    default:
      return "border-[var(--accent-primary)]/30 bg-[var(--accent-soft)] text-[var(--text-primary)]";
  }
}

export const McpAppSandboxView: React.FC<McpAppSandboxViewProps> = ({
  resource,
  isZh,
  reloadEpoch = 0,
  theme = "dark",
  minHeight = MCP_APP_MIN_HEIGHT,
  maxHeight = MCP_APP_MAX_HEIGHT,
  compact = false,
  enableActionBridge = false,
  devMode = false,
  bridgePolicy,
  devStateStore,
  onBridgeMessage,
  onActionResult,
  onValidationError,
  className = ""
}) => {
  const storeT = useT();
  let effectiveLocale: Locale = storeT.locale;
  if (isZh === true) effectiveLocale = "zh";
  else if (isZh === false) effectiveLocale = "en";
  const t = createTranslator(effectiveLocale);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const onBridgeMessageRef = useRef(onBridgeMessage);
  const onActionResultRef = useRef(onActionResult);
  const onValidationErrorRef = useRef(onValidationError);
  onBridgeMessageRef.current = onBridgeMessage;
  onActionResultRef.current = onActionResult;
  onValidationErrorRef.current = onValidationError;

  const fallbackDevStoreRef = useRef<McpAppDevStateStore | null>(null);
  if (!fallbackDevStoreRef.current) {
    fallbackDevStoreRef.current = createMcpAppDevStateStore();
  }
  const activeDevStore = devStateStore ?? fallbackDevStoreRef.current;

  const validation = useMemo(
    () => validateMcpAppResource(resource),
    [resource]
  );

  // 每次资源内容、主题或重载计数变化时生成全新随机 nonce，确保旧 iframe 无法继续通信
  const nonce = useMemo(() => {
    void resource.uri;
    void resource.mimeType;
    void resource.html;
    void reloadEpoch;
    void theme;
    return createBridgeNonce();
  }, [resource.uri, resource.mimeType, resource.html, reloadEpoch, theme]);

  const sandboxedHtml = useMemo(() => {
    if (!validation.valid) return "";
    return buildSandboxedMcpAppDocument(resource, { nonce, theme });
  }, [validation.valid, resource, nonce, theme]);

  const appUri = validation.normalizedUri || resource.uri || "default";
  const equaxisApi =
    typeof window !== "undefined" ? (window as Window & { equaxis?: EquaxisDesktopApi }).equaxis : undefined;
  const registerSandboxDoc =
    equaxisApi?.isElectron && typeof equaxisApi.registerMcpSandboxDoc === "function"
      ? equaxisApi.registerMcpSandboxDoc
      : undefined;
  const [sandboxUrl, setSandboxUrl] = useState<string | null>(null);
  const [sandboxProtocolFailed, setSandboxProtocolFailed] = useState(false);

  const [frameHeight, setFrameHeight] = useState<number>(MCP_APP_DEFAULT_HEIGHT);
  const [bridgeReady, setBridgeReady] = useState(false);
  const [reportedTitle, setReportedTitle] = useState<string | null>(null);
  const [showSecurityDetails, setShowSecurityDetails] = useState(false);
  const [lastNotice, setLastNotice] = useState<{
    level: McpAppNotifyLevel;
    message: string;
  } | null>(null);
  const [confirmQueue, setConfirmQueue] = useState<
    Array<{
      info: McpAppPendingConfirmation;
      resolve: (approved: boolean) => void;
    }>
  >([]);
  const confirmQueueRef = useRef<
    Array<{
      info: McpAppPendingConfirmation;
      resolve: (approved: boolean) => void;
    }>
  >([]);
  const [devStateSnapshot, setDevStateSnapshot] = useState<McpAppDevAppState>(() =>
    activeDevStore.beginReload(appUri, reloadEpoch, nonce)
  );

  const enqueueConfirm = useCallback(
    (entry: { info: McpAppPendingConfirmation; resolve: (approved: boolean) => void }) => {
      confirmQueueRef.current = [...confirmQueueRef.current, entry];
      setConfirmQueue(confirmQueueRef.current);
    },
    []
  );

  const resolveHeadConfirm = useCallback((approved: boolean) => {
    const [head, ...rest] = confirmQueueRef.current;
    if (!head) return;
    confirmQueueRef.current = rest;
    setConfirmQueue(rest);
    head.resolve(approved);
  }, []);

  const rejectAllPendingConfirms = useCallback(() => {
    const pending = confirmQueueRef.current;
    if (pending.length === 0) return;
    confirmQueueRef.current = [];
    setConfirmQueue([]);
    for (const entry of pending) {
      entry.resolve(false);
    }
  }, []);

  useEffect(() => {
    return () => {
      rejectAllPendingConfirms();
    };
  }, [rejectAllPendingConfirms]);

  useEffect(() => {
    setFrameHeight(MCP_APP_DEFAULT_HEIGHT);
    setBridgeReady(false);
    setReportedTitle(null);
    setLastNotice(null);
    rejectAllPendingConfirms();
    setDevStateSnapshot(activeDevStore.beginReload(appUri, reloadEpoch, nonce));
  }, [nonce, appUri, reloadEpoch, activeDevStore, rejectAllPendingConfirms]);

  const actionBridge = useMemo(() => {
    if (!enableActionBridge) return null;
    // 沙箱 iframe 严格锁定 sandbox="allow-scripts"（不含 allow-same-origin），Chromium 中其 event.origin 恒为 opaque "null"；
    // 外层 window message 监听已校验 event.source === iframeRef.current?.contentWindow 且 nonce 精确匹配，故默认显式放行 "null"。
    return createMcpAppActionBridge({
      allowOpaqueOrigin: true,
      ...bridgePolicy,
      devStateStore: bridgePolicy?.devStateStore ?? activeDevStore,
      confirmAction:
        bridgePolicy?.confirmAction ??
        ((req) =>
          new Promise<boolean>((resolve) => {
            const id = req.requestId || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
            enqueueConfirm({
              info: { id, action: req.action, origin: req.origin, params: req.params },
              resolve
            });
          }))
    });
  }, [enableActionBridge, bridgePolicy, activeDevStore, enqueueConfirm]);

  useEffect(() => {
    if (!sandboxedHtml || typeof registerSandboxDoc !== "function") {
      setSandboxUrl(null);
      setSandboxProtocolFailed(false);
      return;
    }
    let cancelled = false;
    setSandboxUrl(null);
    setSandboxProtocolFailed(false);
    void registerSandboxDoc(sandboxedHtml)
      .then((url) => {
        if (!cancelled) {
          const validUrl =
            typeof url === "string" &&
            (url.startsWith("equaxis-sandbox://") ||
              /^\/api\/mcp-sandbox-doc\/[0-9a-f-]{36}\.html$/i.test(url))
              ? url
              : null;
          if (validUrl) {
            setSandboxUrl(validUrl);
            setSandboxProtocolFailed(false);
          } else {
            setSandboxUrl(null);
            setSandboxProtocolFailed(true);
          }
        }
      })
      .catch(() => {
        if (!cancelled) {
          setSandboxUrl(null);
          setSandboxProtocolFailed(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [sandboxedHtml, registerSandboxDoc]);

  useEffect(() => {
    if (!validation.valid) {
      onValidationErrorRef.current?.(validation.errors);
    }
  }, [validation.valid, validation.errors]);

  useEffect(() => {
    if (!validation.valid) return;

    const handleWindowMessage = (event: MessageEvent) => {
      // 第一重校验：消息必须严格来自当前挂载的沙箱 iframe contentWindow
      const frameWindow = iframeRef.current?.contentWindow;
      if (!frameWindow || event.source !== frameWindow) {
        return;
      }

      // 第二重校验：nonce 精确匹配 + 消息类型白名单 + 载荷结构与高度边界夹紧
      const parsed = parseMcpAppBridgeMessage(event.data, nonce);
      if (!parsed) {
        return;
      }

      if (parsed.type === "mcp:ready") {
        setBridgeReady(true);
        if (parsed.title) {
          setReportedTitle(parsed.title);
        }
        if (devMode || enableActionBridge) {
          activeDevStore.recordLog(appUri, { reloadEpoch, kind: "ready", summary: parsed.title || appUri });
          const restored = activeDevStore.getSnapshot(appUri);
          if (restored) {
            try {
              frameWindow.postMessage({ type: "mcp:dev:restoreState", nonce, reloadEpoch, state: restored }, "*");
            } catch {
              // catch-ok: sandbox frame may be unloading during hot reload
            }
          }
          setDevStateSnapshot(activeDevStore.getState(appUri));
        }
      } else if (parsed.type === "mcp:resize") {
        const lower = Math.max(MCP_APP_MIN_HEIGHT, minHeight);
        const upper = Math.min(MCP_APP_MAX_HEIGHT, maxHeight);
        const clamped = Math.max(lower, Math.min(upper, parsed.height));
        setFrameHeight(clamped);
      } else if (parsed.type === "mcp:notify") {
        setLastNotice({ level: parsed.level, message: parsed.message });
        if (devMode) {
          activeDevStore.recordLog(appUri, { reloadEpoch, kind: "notify", summary: `[${parsed.level}] ${parsed.message}` });
          setDevStateSnapshot(activeDevStore.getState(appUri));
        }
      } else if (parsed.type === "mcp:action") {
        if (actionBridge) {
          void actionBridge
            .handleBridgeEvent({
              data: event.data,
              origin: event.origin,
              expectedNonce: nonce,
              appUri,
              targetWindow: frameWindow
            })
            .then((res) => {
              if (res) {
                onActionResultRef.current?.(res);
                if (devMode) setDevStateSnapshot(activeDevStore.getState(appUri));
              }
            });
        } else if (devMode) {
          activeDevStore.applyActionUpdate(appUri, parsed.action, parsed.params, reloadEpoch);
          activeDevStore.recordLog(appUri, { reloadEpoch, kind: "action", summary: parsed.action, detail: parsed.params });
          setDevStateSnapshot(activeDevStore.getState(appUri));
        }
      }

      onBridgeMessageRef.current?.(parsed);
    };

    window.addEventListener("message", handleWindowMessage);
    return () => {
      window.removeEventListener("message", handleWindowMessage);
    };
  }, [validation.valid, nonce, minHeight, maxHeight, actionBridge, devMode, enableActionBridge, appUri, reloadEpoch, activeDevStore]);

  if (!validation.valid) {
    return (
      <div
        data-testid="mcp-app-sandbox-rejected"
        className={`flex flex-col gap-2.5 rounded-xl border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] p-4 text-xs text-[var(--status-danger)] ${className}`}
      >
        <div className="flex items-center gap-2 font-semibold">
          <ShieldAlert className="h-4 w-4 shrink-0" />
          <span>{t("vm.mcpApp.blocked")}</span>
        </div>
        <ul className="list-disc space-y-1 pl-5 text-[11px] leading-relaxed">
          {validation.errors.map((err) => (
            <li key={err}>{err}</li>
          ))}
        </ul>
      </div>
    );
  }

  const displayTitle = reportedTitle || resource.title || validation.normalizedUri;

  return (
    <div
      data-testid="mcp-app-sandbox-view"
      className={`flex flex-col overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] shadow-sm ${className}`}
    >
      {/* 顶部 ui:// 身份徽章与沙箱/CSP 安全状态条 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-3 py-2 text-[11px]">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span
            data-testid="mcp-app-uri-badge"
            title={validation.normalizedUri}
            className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-[var(--accent-primary)]/30 bg-[var(--accent-soft)] px-2 py-0.5 font-mono text-[10.5px] font-medium text-[var(--accent-primary)]"
          >
            <Lock className="h-3 w-3 shrink-0" />
            <span className="truncate">{validation.normalizedUri}</span>
          </span>

          {validation.normalizedMimeType ? (
            <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
              {validation.normalizedMimeType}
            </span>
          ) : null}

          <span className="font-mono text-[10px] text-[var(--text-muted)]">
            {formatMcpAppBytes(validation.byteLength)}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <span
            data-testid="mcp-app-security-badge"
            className="inline-flex items-center gap-1 rounded-md border border-[var(--status-ok)]/30 bg-[var(--status-ok-soft)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--status-ok)]"
          >
            <ShieldCheck className="h-3 w-3 shrink-0" />
            <span>{t("vm.mcpApp.sandboxedBadge", { sandbox: MCP_APP_IFRAME_SANDBOX })}</span>
          </span>

          {!compact ? (
            <>
              <span className="hidden rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)] sm:inline-flex">
                {bridgeReady
                  ? t("vm.mcpApp.readyHeight", { height: frameHeight })
                  : t("vm.mcpApp.loadingHeight", { height: frameHeight })}
              </span>
              <button
                type="button"
                data-testid="mcp-app-security-toggle"
                onClick={() => setShowSecurityDetails((prev) => !prev)}
                className="inline-flex items-center gap-0.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
              >
                <span>{t("vm.mcpApp.policy")}</span>
                {showSecurityDetails ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
              </button>
            </>
          ) : null}
        </div>
      </div>

      {/* 可折叠的沙箱与 CSP 细节说明 */}
      {showSecurityDetails && !compact ? (
        <div
          data-testid="mcp-app-security-details"
          className="space-y-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2 text-[10.5px] text-[var(--text-secondary)]"
        >
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="font-medium text-[var(--text-primary)]">{displayTitle}</span>
            <span>{t("vm.mcpApp.isolationDesc")}</span>
          </div>
          <div className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1 font-mono text-[10px] text-[var(--text-muted)] break-all">
            CSP: {MCP_APP_STRICT_CSP}
          </div>
        </div>
      ) : null}

      {/* 来自沙箱工具的 mcp:notify 轻提示条 */}
      {lastNotice ? (
        <div
          data-testid="mcp-app-notify-banner"
          className={`flex items-center justify-between gap-2 border-b px-3 py-1.5 text-[11px] ${getNoticeToneClass(lastNotice.level)}`}
        >
          <span className="flex min-w-0 items-center gap-1.5">
            {lastNotice.level === "success" ? (
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
            ) : lastNotice.level === "warn" || lastNotice.level === "error" ? (
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            ) : (
              <Info className="h-3.5 w-3.5 shrink-0" />
            )}
            <span className="truncate">{lastNotice.message}</span>
          </span>
          <button
            type="button"
            onClick={() => setLastNotice(null)}
            aria-label={t("a11y.dismiss")}
            title={t("a11y.dismiss")}
            className="shrink-0 rounded p-0.5 opacity-75 transition hover:opacity-100"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      ) : null}

      {/* 隔离渲染区域：在 Electron 中经独立 equaxis-sandbox:// 协议加载以彻底摆脱父窗口 script-src 'self' 继承，降级回退 srcDoc */}
      <div className="relative w-full bg-[var(--bg-canvas)]">
        {typeof registerSandboxDoc === "function" && !sandboxProtocolFailed ? (
          sandboxUrl ? (
            <iframe
              ref={iframeRef}
              key={`${validation.normalizedUri}-${nonce}`}
              data-testid="mcp-app-sandbox-iframe"
              title={displayTitle || "MCP App Sandbox"}
              sandbox={MCP_APP_IFRAME_SANDBOX}
              src={sandboxUrl}
              referrerPolicy="no-referrer"
              style={{ height: `${frameHeight}px` }}
              className="block w-full border-0 bg-white transition-[height] duration-150 ease-out"
            />
          ) : (
            <div
              style={{ height: `${frameHeight}px` }}
              className="flex w-full items-center justify-center bg-white text-xs text-slate-400"
            >
              {t("vm.mcpApp.initializing")}
            </div>
          )
        ) : (
          <iframe
            ref={iframeRef}
            key={`${validation.normalizedUri}-${nonce}`}
            data-testid="mcp-app-sandbox-iframe"
            title={displayTitle || "MCP App Sandbox"}
            sandbox={MCP_APP_IFRAME_SANDBOX}
            srcDoc={sandboxedHtml}
            referrerPolicy="no-referrer"
            style={{ height: `${frameHeight}px` }}
            className="block w-full border-0 bg-white transition-[height] duration-150 ease-out"
          />
        )}
      </div>

      <McpAppDevInspector
        locale={effectiveLocale}
        reloadEpoch={reloadEpoch}
        nonce={nonce}
        enableActionBridge={enableActionBridge}
        devMode={devMode}
        devState={devStateSnapshot}
        pendingConfirmation={confirmQueue[0]?.info ?? null}
        onResolveConfirmation={resolveHeadConfirm}
        onClearLogs={() => {
          setDevStateSnapshot(activeDevStore.clearLogs(appUri));
        }}
      />
    </div>
  );
};
