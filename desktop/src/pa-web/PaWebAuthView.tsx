import React, { useState } from "react";
import { ChevronDown, Eye, EyeOff, KeyRound, Link2, Loader2, ShieldAlert, ShieldCheck } from "lucide-react";
import { EquaxisMark } from "@/components/EquaxisMark";
import { selectByLocale } from "@/lib/i18n";
import { useDesktopStore } from "@/store/useDesktopStore";
import { PaWebAppearanceControls } from "./PaWebAppearanceControls";
import type { PaRelayWebClient, WebUiSnapshot } from "./pa-relay-client";

export interface PaWebAuthViewProps {
  client: PaRelayWebClient;
  snap: WebUiSnapshot;
}

/** PA Web 登录与一次性配对码认证页面（复刻桌面端三套主题美学） */
export const PaWebAuthView: React.FC<PaWebAuthViewProps> = ({ client, snap }) => {
  const locale = useDesktopStore((s) => s.locale);
  const [pairCode, setPairCode] = useState("");
  const [deviceName, setDeviceName] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const [relayInput, setRelayInput] = useState(() => snap.relayUrl);
  const [tokenInput, setTokenInput] = useState("");
  const [showToken, setShowToken] = useState(false);

  const handlePairSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = pairCode.trim();
    if (!cleaned || submitting) return;
    setSubmitting(true);
    try {
      await client.startPairClaim({
        pairCode: cleaned,
        ...(deviceName.trim() ? { deviceName: deviceName.trim() } : {}),
        ...(relayInput.trim() && relayInput.trim() !== snap.relayUrl
          ? { relayUrl: relayInput.trim() }
          : {})
      });
    } catch {
      // catch-ok: 错误信息已写入 client.getUiSnapshot().authError 并在卡片内展示
    } finally {
      setSubmitting(false);
    }
  };

  const handleTokenSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!tokenInput.trim()) return;
    client.connectWithToken(tokenInput, relayInput);
  };

  return (
    <div className="flex h-[100dvh] w-full flex-col overflow-y-auto bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)]/85 px-3 py-2.5 sm:px-6 sm:py-3">
        <div className="flex min-w-0 items-center gap-2">
          <EquaxisMark className="h-6 w-6 shrink-0" thinking={Boolean(snap.pendingPair)} />
          <div className="flex min-w-0 items-center gap-2">
            <span className="whitespace-nowrap text-[14px] font-semibold tracking-tight text-[var(--text-strong)]">
              Equaxis PA
            </span>
            <span className="hidden rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--accent-primary)] sm:inline-flex">
              Remote
            </span>
          </div>
        </div>
        <PaWebAppearanceControls compact />
      </header>

      <main className="flex flex-1 items-center justify-center px-4 py-8 pb-[max(2rem,env(safe-area-inset-bottom))]">
        <div className="w-full max-w-[440px] space-y-4">
          <section
            style={{ boxShadow: "var(--specular-top), var(--shadow-mini-pane)" }}
            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 sm:p-6"
          >
            <div className="mb-5 flex items-start gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-chrome)]">
                <EquaxisMark className="h-6 w-6" thinking={Boolean(snap.pendingPair)} />
              </div>
              <div className="min-w-0">
                <h1 className="text-[16px] font-semibold leading-snug text-[var(--text-strong)]">
                  {selectByLocale(locale, "连接你的 Equaxis 桌面工作台", "Connect to Equaxis Desktop")}
                </h1>
                <p className="mt-1 text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
                  {selectByLocale(
                    locale,
                    "在电脑端 Equaxis PA 面板生成 6 位配对码或扫码打开链接，授权后即可在网页与手机上实时远程协同。",
                    "Enter the 6-digit pairing code generated on your desktop Equaxis PA panel to pair this browser securely."
                  )}
                </p>
              </div>
            </div>

            {snap.pendingPair ? (
              <div
                data-testid="web-pair-pending-card"
                className="space-y-4 rounded-xl border border-[var(--accent-primary)]/30 bg-[var(--bg-chrome)] p-4"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-[12px] font-medium text-[var(--accent-primary)]">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    {selectByLocale(locale, "等待桌面端确认批准", "Waiting for desktop approval")}
                  </span>
                  <span className="font-mono text-[11px] text-[var(--text-muted)]">
                    #{snap.pendingPair.pairId.slice(0, 8)}
                  </span>
                </div>

                <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3 text-center">
                  <div className="text-[11px] text-[var(--text-muted)]">
                    {selectByLocale(locale, "安全核对码（请在电脑端核对一致后点批准）", "Verification code")}
                  </div>
                  <div className="mt-1 font-mono text-[22px] font-semibold tracking-[0.28em] text-[var(--text-strong)]">
                    {snap.pendingPair.verifyCode}
                  </div>
                </div>

                <p className="text-[12px] leading-relaxed text-[var(--text-secondary)]">
                  {snap.pendingPair.statusText}
                </p>

                <button
                  type="button"
                  data-testid="web-cancel-pair-btn"
                  onClick={() => client.cancelPairClaim()}
                  className="inline-flex h-9 w-full items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 text-[13px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                >
                  {selectByLocale(locale, "取消配对请求", "Cancel pairing request")}
                </button>
              </div>
            ) : (
              <form onSubmit={(e) => void handlePairSubmit(e)} className="space-y-3.5">
                <div>
                  <label
                    htmlFor="pairCodeInput"
                    className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]"
                  >
                    {selectByLocale(locale, "6 位一次性配对码", "6-digit pairing code")}
                  </label>
                  <input
                    id="pairCodeInput"
                    data-testid="web-pair-code-input"
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={8}
                    value={pairCode}
                    onChange={(e) => setPairCode(e.target.value)}
                    placeholder="123456"
                    className="h-12 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 text-center font-mono text-[20px] font-semibold tracking-[0.35em] text-[var(--text-strong)] placeholder:tracking-[0.25em] placeholder:text-[var(--text-muted)]/60 focus:border-[var(--border-focus)] focus:outline-none"
                  />
                </div>

                <div>
                  <label
                    htmlFor="deviceNameInput"
                    className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]"
                  >
                    {selectByLocale(locale, "设备名称（可选）", "Device name (optional)")}
                  </label>
                  <input
                    id="deviceNameInput"
                    data-testid="web-device-name-input"
                    type="text"
                    maxLength={48}
                    value={deviceName}
                    onChange={(e) => setDeviceName(e.target.value)}
                    placeholder={selectByLocale(locale, "例如：我的手机 / iPad / 办公浏览器", "e.g. Phone / Office Browser")}
                    className="h-9 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 text-[16px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--border-focus)] focus:outline-none sm:text-[13px]"
                  />
                </div>

                <button
                  type="submit"
                  data-testid="web-pair-submit-btn"
                  disabled={!pairCode.trim() || submitting}
                  className="inline-flex h-10 w-full items-center justify-center gap-2 rounded-md bg-[var(--accent-primary)] px-4 text-[13.5px] font-medium text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {submitting ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <ShieldCheck className="h-4 w-4" />
                  )}
                  <span>
                    {submitting
                      ? selectByLocale(locale, "正在提交配对请求…", "Submitting request…")
                      : selectByLocale(locale, "请求接入电脑", "Request access")}
                  </span>
                </button>
              </form>
            )}

            {snap.authError && (
              <div
                data-testid="web-auth-error"
                role="alert"
                className="mt-3.5 flex items-start gap-2 rounded-md border border-[var(--status-danger)]/25 bg-[var(--status-danger-soft)] px-3 py-2 text-[12px] leading-relaxed text-[var(--status-danger)]"
              >
                <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
                <span className="min-w-0 break-words">{snap.authError}</span>
              </div>
            )}
          </section>

          <details
            data-testid="web-advanced-auth-details"
            className="group rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/80"
          >
            <summary className="flex cursor-pointer list-none items-center justify-between px-4 py-3 text-[12.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]">
              <span className="inline-flex items-center gap-2">
                <KeyRound className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                {selectByLocale(locale, "高级连接：使用 Relay 地址或 PA Token", "Advanced: Relay URL or manual PA Token")}
              </span>
              <ChevronDown className="h-4 w-4 text-[var(--text-muted)] transition-transform group-open:rotate-180" />
            </summary>

            <form
              onSubmit={handleTokenSubmit}
              className="space-y-3 border-t border-[var(--border-subtle)] px-4 py-3.5"
            >
              <div>
                <label
                  htmlFor="relayUrlInput"
                  className="mb-1 flex items-center gap-1.5 text-[11.5px] font-medium text-[var(--text-secondary)]"
                >
                  <Link2 className="h-3 w-3 text-[var(--text-muted)]" />
                  {selectByLocale(locale, "Relay 中继地址", "Relay URL")}
                </label>
                <input
                  id="relayUrlInput"
                  data-testid="web-relay-url-input"
                  type="url"
                  value={relayInput}
                  onChange={(e) => setRelayInput(e.target.value)}
                  placeholder="https://equaxis-pa-relay.example.workers.dev"
                  className="h-9 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 font-mono text-[16px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--border-focus)] focus:outline-none sm:text-[12.5px]"
                />
              </div>

              <div>
                <label
                  htmlFor="tokenInput"
                  className="mb-1 block text-[11.5px] font-medium text-[var(--text-secondary)]"
                >
                  {selectByLocale(locale, "PA Token / 设备密钥", "PA Token / Device token")}
                </label>
                <div className="relative flex items-center">
                  <input
                    id="tokenInput"
                    data-testid="web-token-input"
                    type={showToken ? "text" : "password"}
                    value={tokenInput}
                    onChange={(e) => setTokenInput(e.target.value)}
                    placeholder={selectByLocale(locale, "粘贴长期或设备 Token…", "Paste PA or device token…")}
                    className="h-9 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-input)] pl-3 pr-9 font-mono text-[16px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--border-focus)] focus:outline-none sm:text-[12.5px]"
                  />
                  <button
                    type="button"
                    aria-label={selectByLocale(
                      locale,
                      showToken ? "隐藏 Token" : "显示 Token",
                      showToken ? "Hide token" : "Show token"
                    )}
                    onClick={() => setShowToken((prev) => !prev)}
                    className="absolute right-1.5 inline-flex h-6 w-6 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    {showToken ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                  </button>
                </div>
              </div>

              <button
                type="submit"
                data-testid="web-token-submit-btn"
                disabled={!tokenInput.trim()}
                className="inline-flex h-9 w-full items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-3 text-[12.5px] font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)] disabled:cursor-not-allowed disabled:opacity-50"
              >
                {selectByLocale(locale, "使用 Token 直接连接", "Connect with token")}
              </button>
            </form>
          </details>
        </div>
      </main>
    </div>
  );
};
