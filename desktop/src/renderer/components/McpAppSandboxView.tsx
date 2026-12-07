import React, { useEffect, useMemo, useRef, useState } from "react";
import type { EquaxisDesktopApi } from "@shared/protocol";
import { useT } from "../lib/i18n";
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
  formatMcpAppBytes,
  MCP_APP_DEFAULT_HEIGHT,
  MCP_APP_IFRAME_SANDBOX,
  MCP_APP_MAX_HEIGHT,
  MCP_APP_MIN_HEIGHT,
  MCP_APP_STRICT_CSP,
  parseMcpAppBridgeMessage,
  validateMcpAppResource,
  type McpAppBridgeMessage,
  type McpAppNotifyLevel,
  type McpAppResourceInput
} from "../lib/mcp-apps";

export interface McpAppSandboxViewProps {
  /** 待隔离渲染的 MCP App（ui://）资源 */
  resource: McpAppResourceInput;
  /** 是否使用简体中文界面文案 */
  isZh?: boolean;
  /** 外部强制重载计数 */
  reloadEpoch?: number;
  /** 宿主当前主题 */
  theme?: "dark" | "light";
  /** 最小/最大高度限制（自动受 80..2400 夹紧约束） */
  minHeight?: number;
  maxHeight?: number;
  /** 紧凑模式（省略扩展安全详情栏） */
  compact?: boolean;
  /** 通过 nonce 与 source 双重校验后的桥接事件回调 */
  onBridgeMessage?: (message: McpAppBridgeMessage) => void;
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
  isZh = true,
  reloadEpoch = 0,
  theme = "dark",
  minHeight = MCP_APP_MIN_HEIGHT,
  maxHeight = MCP_APP_MAX_HEIGHT,
  compact = false,
  onBridgeMessage,
  onValidationError,
  className = ""
}) => {
  const t = useT();
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const onBridgeMessageRef = useRef(onBridgeMessage);
  const onValidationErrorRef = useRef(onValidationError);
  onBridgeMessageRef.current = onBridgeMessage;
  onValidationErrorRef.current = onValidationError;

  const validation = useMemo(
    () => validateMcpAppResource(resource),
    [resource.uri, resource.mimeType, resource.html]
  );

  // 每次资源内容、主题或重载计数变化时生成全新随机 nonce，确保旧 iframe 无法继续通信
  const nonce = useMemo(
    () => createBridgeNonce(),
    [resource.uri, resource.mimeType, resource.html, reloadEpoch, theme]
  );

  const sandboxedHtml = useMemo(() => {
    if (!validation.valid) return "";
    return buildSandboxedMcpAppDocument(resource, { nonce, theme });
  }, [validation.valid, resource, nonce, theme]);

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

  useEffect(() => {
    setFrameHeight(MCP_APP_DEFAULT_HEIGHT);
    setBridgeReady(false);
    setReportedTitle(null);
    setLastNotice(null);
  }, [nonce]);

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
          setSandboxUrl(typeof url === "string" && url.startsWith("equaxis-sandbox://") ? url : null);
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
      } else if (parsed.type === "mcp:resize") {
        const lower = Math.max(MCP_APP_MIN_HEIGHT, minHeight);
        const upper = Math.min(MCP_APP_MAX_HEIGHT, maxHeight);
        const clamped = Math.max(lower, Math.min(upper, parsed.height));
        setFrameHeight(clamped);
      } else if (parsed.type === "mcp:notify") {
        setLastNotice({ level: parsed.level, message: parsed.message });
      }

      onBridgeMessageRef.current?.(parsed);
    };

    window.addEventListener("message", handleWindowMessage);
    return () => {
      window.removeEventListener("message", handleWindowMessage);
    };
  }, [validation.valid, nonce, minHeight, maxHeight]);

  if (!validation.valid) {
    return (
      <div
        data-testid="mcp-app-sandbox-rejected"
        className={`flex flex-col gap-2.5 rounded-xl border border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] p-4 text-xs text-[var(--status-danger)] ${className}`}
      >
        <div className="flex items-center gap-2 font-semibold">
          <ShieldAlert className="h-4 w-4 shrink-0" />
          <span>
            {isZh ? "MCP App 资源未通过安全校验，已拦截渲染" : "MCP App resource blocked by security guard"}
          </span>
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
            <span>
              {isZh
                ? `已隔离 · ${MCP_APP_IFRAME_SANDBOX}`
                : `Sandboxed · ${MCP_APP_IFRAME_SANDBOX}`}
            </span>
          </span>

          {!compact ? (
            <>
              <span className="hidden rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)] sm:inline-flex">
                {bridgeReady
                  ? isZh
                    ? `就绪 · ${frameHeight}px`
                    : `Ready · ${frameHeight}px`
                  : isZh
                    ? `加载中 · ${frameHeight}px`
                    : `Loading · ${frameHeight}px`}
              </span>
              <button
                type="button"
                data-testid="mcp-app-security-toggle"
                onClick={() => setShowSecurityDetails((prev) => !prev)}
                className="inline-flex items-center gap-0.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
              >
                <span>{isZh ? "安全策略" : "Policy"}</span>
                {showSecurityDetails ? (
                  <ChevronUp className="h-3 w-3" />
                ) : (
                  <ChevronDown className="h-3 w-3" />
                )}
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
            <span>
              {isZh
                ? "隔离边界：不透明源（无 allow-same-origin）、禁止弹窗与顶层导航、禁止表单提交、postMessage 绑定随机 nonce 与 source 引用校验。"
                : "Isolation: opaque origin (no allow-same-origin), no popups/top-navigation/forms, nonce + event.source verified postMessage bridge."}
            </span>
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
              {isZh ? "正在初始化隔离沙箱…" : "Initializing isolated sandbox…"}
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
    </div>
  );
};
