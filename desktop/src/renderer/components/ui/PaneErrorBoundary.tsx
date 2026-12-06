import React from "react";
import { AlertTriangle, Check, Copy, RotateCcw } from "lucide-react";
import { createTranslator, type Locale } from "../../lib/i18n";

/** 对窗格错误消息进行敏感凭据脱敏与长度收敛，避免泄露密钥或超长堆栈 */
export function sanitizePaneErrorMessage(err: unknown): string {
  const raw =
    err instanceof Error
      ? err.message || err.name || "Unknown rendering error"
      : typeof err === "string"
        ? err
        : String(err ?? "Unknown rendering error");
  const normalized = raw
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]")
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{10,}|xox[baprs]-[A-Za-z0-9-]{8,})\b/g, "[REDACTED]")
    .replace(/([a-zA-Z0-9+.-]+:\/\/[^:\s/@]+:)[^@\s/]+@/g, "$1[REDACTED]@")
    .replace(/\s+/g, " ")
    .trim();
  const safe = normalized || "Unknown rendering error";
  return safe.length > 240 ? `${safe.slice(0, 237)}...` : safe;
}

export interface PaneErrorBoundaryProps extends Partial<{ isZh: boolean }> {
  paneId: string;
  paneTitle?: string;
  locale?: Locale;
  resetKey?: string;
  compact?: boolean;
  children: React.ReactNode;
  onError?: (error: Error, info: React.ErrorInfo) => void;
}

interface PaneErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
  copied: boolean;
  retryNonce: number;
}

/**
 * 工作区窗格与内联重型预览块的局部容错边界。
 * 捕获懒加载 chunk 失败或子组件渲染异常，避免单个窗格崩坏波及主工作台。
 */
export class PaneErrorBoundary extends React.Component<
  PaneErrorBoundaryProps,
  PaneErrorBoundaryState
> {
  private copyTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(props: PaneErrorBoundaryProps) {
    super(props);
    this.state = {
      hasError: false,
      errorMessage: "",
      copied: false,
      retryNonce: 0
    };
  }

  static getDerivedStateFromError(error: unknown): Partial<PaneErrorBoundaryState> {
    return {
      hasError: true,
      errorMessage: sanitizePaneErrorMessage(error)
    };
  }

  override componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.warn(`[pane-error-boundary:${this.props.paneId}]`, sanitizePaneErrorMessage(error));
    this.props.onError?.(error, info);
  }

  override componentDidUpdate(prevProps: PaneErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState((prev) => ({
        hasError: false,
        errorMessage: "",
        copied: false,
        retryNonce: prev.retryNonce + 1
      }));
    }
  }

  override componentWillUnmount(): void {
    if (this.copyTimer !== null) {
      clearTimeout(this.copyTimer);
      this.copyTimer = null;
    }
  }

  private readonly handleRetry = () => {
    this.setState((prev) => ({
      hasError: false,
      errorMessage: "",
      copied: false,
      retryNonce: prev.retryNonce + 1
    }));
  };

  private readonly handleCopy = () => {
    const label = this.props.paneTitle || this.props.paneId;
    const payload = `[${label}] ${this.state.errorMessage}`;
    if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) return;
    void navigator.clipboard
      .writeText(payload)
      .then(() => {
        this.setState({ copied: true });
        if (this.copyTimer !== null) clearTimeout(this.copyTimer);
        this.copyTimer = setTimeout(() => {
          this.setState({ copied: false });
        }, 1600);
      })
      .catch(() => {
        // catch-ok: 剪贴板写入在无权限或无头测试环境中忽略即可
      });
  };

  override render(): React.ReactNode {
    if (!this.state.hasError) {
      return <React.Fragment key={this.state.retryNonce}>{this.props.children}</React.Fragment>;
    }

    const { paneId, paneTitle, isZh = true, locale: localeProp, compact = false } = this.props;
    let locale: Locale = "zh";
    if (localeProp) locale = localeProp;
    else if (!isZh) locale = "en";
    const t = createTranslator(locale);
    const title = paneTitle
      ? t("vm.paneError.titleWithPane", { paneTitle })
      : t("vm.paneError.titleGeneric");

    return (
      <div
        role="alert"
        data-testid={`pane-error-boundary-${paneId}`}
        className={`flex h-full w-full min-h-[96px] flex-col items-center justify-center bg-[var(--bg-surface)] text-center ${
          compact ? "gap-2 px-3 py-3" : "gap-3 px-5 py-6"
        }`}
      >
        <div className="flex items-center gap-2 text-[var(--accent-danger,#e06c75)]">
          <AlertTriangle className={compact ? "h-4 w-4 shrink-0" : "h-5 w-5 shrink-0"} />
          <span className={compact ? "text-[12px] font-medium" : "text-[13.5px] font-medium"}>
            {title}
          </span>
        </div>

        <p
          data-testid={`pane-error-message-${paneId}`}
          className={`max-w-md break-words rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 font-mono text-[var(--text-secondary)] ${
            compact ? "text-[11px] leading-4" : "text-[11.5px] leading-5"
          }`}
        >
          {this.state.errorMessage}
        </p>

        <div className="flex flex-wrap items-center justify-center gap-2">
          <button
            type="button"
            data-testid={`pane-error-retry-${paneId}`}
            onClick={this.handleRetry}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated,var(--bg-canvas))] px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            <span>{t("vm.paneError.retry")}</span>
          </button>

          <button
            type="button"
            data-testid={`pane-error-copy-${paneId}`}
            onClick={this.handleCopy}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-transparent px-2.5 py-1 text-[11.5px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            {this.state.copied ? (
              <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
            <span>{this.state.copied ? t("vm.paneError.copied") : t("vm.paneError.copyError")}</span>
          </button>
        </div>
      </div>
    );
  }
}
