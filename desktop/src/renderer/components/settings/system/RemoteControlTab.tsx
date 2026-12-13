import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Check,
  Copy,
  Eye,
  EyeOff,
  Laptop,
  Radio,
  RefreshCw,
  Server,
  Smartphone,
  Terminal,
  X
} from "lucide-react";
import { useT } from "../../../lib/i18n";
import { useDesktopStore } from "../../../store/useDesktopStore";
import { QrCodeSvg } from "../../pa/QrCodeSvg";
import { SettingRow, SettingSection, ToggleSwitch } from "../SettingsPrimitives";

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // catch-ok: fallback below handles restricted clipboard contexts
  }
  try {
    if (typeof document === "undefined") return false;
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(area);
    return ok;
  } catch {
    // catch-ok: clipboard fallback unavailable in non-DOM environment
    return false;
  }
}

export const RemoteControlTab: React.FC = () => {
  const locale = useDesktopStore((s) => s.locale);
  const t = useT(locale);
  const paState = useDesktopStore((s) => s.paState);
  const paLoading = useDesktopStore((s) => s.paLoading);
  const paSaving = useDesktopStore((s) => s.paSaving);
  const paError = useDesktopStore((s) => s.paError);
  const paActiveNodeId = useDesktopStore((s) => s.paActiveNodeId);
  const paRefreshState = useDesktopStore((s) => s.paRefreshState);
  const paUpdateConfig = useDesktopStore((s) => s.paUpdateConfig);
  const paToggleNodeUplink = useDesktopStore((s) => s.paToggleNodeUplink);
  const paToggleFleetClient = useDesktopStore((s) => s.paToggleFleetClient);
  const paSelectNode = useDesktopStore((s) => s.paSelectNode);
  const paClearError = useDesktopStore((s) => s.paClearError);
  const setSettingsOpen = useDesktopStore((s) => s.setSettingsOpen);

  const [relayUrl, setRelayUrl] = useState("");
  const [nodeName, setNodeName] = useState("");
  const [tokenInput, setTokenInput] = useState("");
  const [reenteringToken, setReenteringToken] = useState(false);
  const [showToken, setShowToken] = useState(false);
  const [savedBanner, setSavedBanner] = useState(false);
  const [copiedTarget, setCopiedTarget] = useState<"mobile" | "join" | null>(null);
  const dirtyRef = useRef(false);
  const copyTimerRef = useRef<number | null>(null);
  const savedTimerRef = useRef<number | null>(null);

  useEffect(() => {
    void paRefreshState();
  }, [paRefreshState]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
    };
  }, []);

  const config = paState?.config;
  const localStatus = paState?.localStatus;
  const fleetNodes = paState?.fleet?.nodes ?? [];
  const hasStoredToken = Boolean(config?.hasToken);
  const tokenEditable = !hasStoredToken || reenteringToken;

  useEffect(() => {
    if (!config || dirtyRef.current) return;
    setRelayUrl(config.relayUrl || "");
    setNodeName(config.nodeName || "");
  }, [config]);

  const handleCopy = useCallback(async (target: "mobile" | "join", text: string) => {
    const ok = await copyTextToClipboard(text);
    if (!ok) return;
    setCopiedTarget(target);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedTarget((prev) => (prev === target ? null : prev));
    }, 1800);
  }, []);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const patch: { relayUrl: string; nodeName: string; token?: string } = {
      relayUrl: relayUrl.trim(),
      nodeName: nodeName.trim()
    };
    const nextToken = tokenInput.trim();
    if (tokenEditable && nextToken) {
      patch.token = nextToken;
    }
    const updated = await paUpdateConfig(patch);
    if (!updated) return;
    dirtyRef.current = false;
    setTokenInput("");
    setReenteringToken(false);
    setShowToken(false);
    setSavedBanner(true);
    if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
    savedTimerRef.current = window.setTimeout(() => setSavedBanner(false), 2600);
  };

  const renderConnectionBadge = (connected: boolean, connecting: boolean, configured: boolean) => {
    if (!configured) {
      return (
        <span className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-hover)] px-2 py-0.5 text-[11px] text-[var(--text-muted)]">
          <span className="h-1.5 w-1.5 rounded-full bg-[var(--text-muted)]/60" />
          {t("pa.settings.statusUnconfigured")}
        </span>
      );
    }
    if (connected) {
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-[var(--status-ok-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--status-ok)]">
          <span className="h-1.5 w-1.5 rounded-full bg-[var(--status-ok)]" />
          {t("pa.settings.statusConnected")}
        </span>
      );
    }
    if (connecting) {
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-[var(--status-warn-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--status-warn)]">
          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--status-warn)]" />
          {t("pa.settings.statusConnecting")}
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-hover)] px-2 py-0.5 text-[11px] text-[var(--text-muted)]">
        <span className="h-1.5 w-1.5 rounded-full bg-[var(--text-muted)]" />
        {t("pa.settings.statusDisconnected")}
      </span>
    );
  };

  const tokenDescription = hasStoredToken
    ? t("pa.settings.tokenDescStored", { mask: config?.tokenMask || "••••••" })
    : t("pa.settings.tokenDescEmpty");

  return (
    <div id="pa-remote-control" className="space-y-6 pb-8">
      {paError && (
        <div className="flex items-start justify-between gap-2 rounded-lg border border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] px-3 py-2 text-[12px] text-[var(--status-danger)]">
          <span className="min-w-0 flex-1 break-words">{paError}</span>
          <button
            type="button"
            onClick={paClearError}
            aria-label={t("pa.workspace.dismissErrorAria")}
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--status-danger)] transition-colors hover:bg-[var(--status-danger)]/15"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Relay 中继与本机身份表单 */}
      <form onSubmit={(e) => void handleSave(e)}>
        <SettingSection title={t("pa.settings.configSection")} description={t("pa.settings.configDesc")}>
          <SettingRow
            title={t("pa.settings.relayUrlLabel")}
            description={t("pa.settings.relayUrlDesc")}
            icon={<Server className="h-4 w-4 text-[var(--text-muted)]" />}
            control={
              <input
                type="url"
                value={relayUrl}
                onChange={(e) => {
                  dirtyRef.current = true;
                  setRelayUrl(e.target.value);
                }}
                placeholder={t("pa.settings.relayUrlPlaceholder")}
                className="w-64 max-w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent-primary)] focus:outline-none"
              />
            }
          />

          <SettingRow
            title={t("pa.settings.tokenLabel")}
            description={tokenDescription}
            control={
              tokenEditable ? (
                <div className="flex items-center gap-1.5">
                  <div className="relative flex items-center">
                    <input
                      type={showToken ? "text" : "password"}
                      value={tokenInput}
                      onChange={(e) => {
                        dirtyRef.current = true;
                        setTokenInput(e.target.value);
                      }}
                      placeholder={
                        hasStoredToken
                          ? t("pa.settings.tokenPlaceholderStored")
                          : t("pa.settings.tokenPlaceholderEmpty")
                      }
                      autoComplete="off"
                      className="w-56 max-w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-1.5 pl-2.5 pr-8 font-mono text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent-primary)] focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => setShowToken((prev) => !prev)}
                      aria-label={showToken ? t("a11y.hideToken") : t("a11y.showToken")}
                      className="absolute right-1.5 flex h-6 w-6 items-center justify-center rounded text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      {showToken ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                    </button>
                  </div>
                  {hasStoredToken && (
                    <button
                      type="button"
                      onClick={() => {
                        setReenteringToken(false);
                        setTokenInput("");
                        setShowToken(false);
                      }}
                      className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[12px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)]"
                    >
                      {t("pa.settings.tokenCancelReenter")}
                    </button>
                  )}
                </div>
              ) : (
                <div className="flex items-center gap-2">
                  <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-[12px] text-[var(--text-secondary)]">
                    {config?.tokenMask || "••••••"}
                  </span>
                  <button
                    type="button"
                    onClick={() => setReenteringToken(true)}
                    className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                  >
                    {t("pa.settings.tokenReenter")}
                  </button>
                </div>
              )
            }
          />

          <SettingRow
            title={t("pa.settings.nodeNameLabel")}
            description={t("pa.settings.nodeNameDesc")}
            icon={<Laptop className="h-4 w-4 text-[var(--text-muted)]" />}
            control={
              <input
                type="text"
                value={nodeName}
                onChange={(e) => {
                  dirtyRef.current = true;
                  setNodeName(e.target.value);
                }}
                placeholder={t("pa.settings.nodeNamePlaceholder")}
                className="w-56 max-w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent-primary)] focus:outline-none"
              />
            }
          />

          <div className="flex items-center justify-end gap-3 px-4 py-3">
            {savedBanner && (
              <span className="inline-flex items-center gap-1 text-[12px] text-[var(--status-ok)]">
                <Check className="h-3.5 w-3.5" />
                {t("pa.settings.savedHint")}
              </span>
            )}
            <button
              type="submit"
              disabled={paSaving}
              className="rounded-lg bg-[var(--accent-primary)] px-3.5 py-1.5 text-[12.5px] font-medium text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)] disabled:opacity-50"
            >
              {paSaving ? t("pa.settings.savingBtn") : t("pa.settings.saveBtn")}
            </button>
          </div>
        </SettingSection>
      </form>

      {/* 双向连接开关 */}
      <SettingSection title={t("pa.settings.switchesSection")} description={t("pa.settings.switchesDesc")}>
        <div className="divide-y divide-[var(--border-subtle)]">
          <div>
            <SettingRow
              title={t("pa.settings.nodeUplinkTitle")}
              description={t("pa.settings.nodeUplinkDesc")}
              icon={<Radio className="h-4 w-4 text-[var(--text-muted)]" />}
              control={
                <div className="flex items-center gap-2.5">
                  {renderConnectionBadge(
                    Boolean(localStatus?.nodeConnected),
                    Boolean(localStatus?.nodeConnecting),
                    Boolean(config?.configured)
                  )}
                  <ToggleSwitch
                    checked={Boolean(config?.autoConnectNode)}
                    disabled={paSaving}
                    label={t("pa.settings.nodeUplinkTitle")}
                    onChange={(enabled) => void paToggleNodeUplink(enabled)}
                  />
                </div>
              }
            />
            {localStatus?.nodeLastError && (
              <div className="px-4 pb-2.5 text-[11.5px] text-[var(--status-danger)]">
                {t("pa.settings.lastErrorPrefix")}
                {localStatus.nodeLastError}
              </div>
            )}
          </div>

          <div>
            <SettingRow
              title={t("pa.settings.fleetClientTitle")}
              description={t("pa.settings.fleetClientDesc")}
              icon={<Smartphone className="h-4 w-4 text-[var(--text-muted)]" />}
              control={
                <div className="flex items-center gap-2.5">
                  {renderConnectionBadge(
                    Boolean(localStatus?.clientConnected),
                    Boolean(localStatus?.clientConnecting),
                    Boolean(config?.configured)
                  )}
                  <ToggleSwitch
                    checked={Boolean(config?.autoConnectClient)}
                    disabled={paSaving}
                    label={t("pa.settings.fleetClientTitle")}
                    onChange={(enabled) => void paToggleFleetClient(enabled)}
                  />
                </div>
              }
            />
            {localStatus?.clientLastError && (
              <div className="px-4 pb-2.5 text-[11.5px] text-[var(--status-danger)]">
                {t("pa.settings.lastErrorPrefix")}
                {localStatus.clientLastError}
              </div>
            )}
          </div>
        </div>
      </SettingSection>

      {/* 手机端直连扫码 (PWA) */}
      <SettingSection title={t("pa.settings.mobileSection")} description={t("pa.settings.mobileDesc")}>
        <div className="p-4">
          {paState?.mobileUrl ? (
            <div className="flex flex-col items-start gap-4 sm:flex-row sm:items-center">
              <div className="shrink-0 rounded-xl border border-[var(--border-subtle)] bg-[#FFFFFF] p-2 shadow-sm">
                <QrCodeSvg
                  value={paState.mobileUrl}
                  size={172}
                  ecLevel="M"
                  ariaLabel={t("pa.settings.qrAriaLabel")}
                />
              </div>
              <div className="min-w-0 flex-1 space-y-2.5">
                <div className="text-[12px] font-medium text-[var(--text-primary)]">
                  {t("pa.settings.mobileUrlLabel")}
                </div>
                <div className="select-all break-all rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-[11.5px] text-[var(--text-secondary)]">
                  {paState.mobileUrl}
                </div>
                <button
                  type="button"
                  onClick={() => void handleCopy("mobile", paState.mobileUrl || "")}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                >
                  {copiedTarget === "mobile" ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-[var(--status-ok)]" />
                      {t("pa.settings.copiedBtn")}
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" />
                      {t("pa.settings.copyBtn")}
                    </>
                  )}
                </button>
              </div>
            </div>
          ) : (
            <div className="rounded-lg border border-dashed border-[var(--border-subtle)] px-3.5 py-4 text-[12.5px] text-[var(--text-muted)]">
              {t("pa.settings.mobileNotConfigured")}
            </div>
          )}
        </div>
      </SettingSection>

      {/* 其他电脑一键接入命令 */}
      <SettingSection title={t("pa.settings.joinSection")} description={t("pa.settings.joinDesc")}>
        <div className="p-4">
          {paState?.joinCommand ? (
            <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center">
              <div className="flex min-w-0 flex-1 items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
                <Terminal className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                <code className="min-w-0 flex-1 select-all break-all font-mono text-[11.5px] text-[var(--text-primary)]">
                  {paState.joinCommand}
                </code>
              </div>
              <button
                type="button"
                onClick={() => void handleCopy("join", paState.joinCommand || "")}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
              >
                {copiedTarget === "join" ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-[var(--status-ok)]" />
                    {t("pa.settings.copiedBtn")}
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" />
                    {t("pa.settings.copyBtn")}
                  </>
                )}
              </button>
            </div>
          ) : (
            <div className="rounded-lg border border-dashed border-[var(--border-subtle)] px-3.5 py-4 text-[12.5px] text-[var(--text-muted)]">
              {t("pa.settings.joinNotConfigured")}
            </div>
          )}
        </div>
      </SettingSection>

      {/* 舰队节点清单 */}
      <SettingSection
        title={t("pa.settings.fleetSection")}
        description={t("pa.settings.fleetDesc")}
        action={
          <button
            type="button"
            onClick={() => void paRefreshState()}
            disabled={paLoading}
            className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[12px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${paLoading ? "animate-spin" : ""}`} />
            {t("pa.settings.fleetRefresh")}
          </button>
        }
      >
        <div className="divide-y divide-[var(--border-subtle)]">
          {fleetNodes.length === 0 ? (
            <div className="px-4 py-5 text-[12.5px] text-[var(--text-muted)]">
              {t("pa.settings.fleetEmpty")}
            </div>
          ) : (
            fleetNodes.map((node) => {
              const isLocal = Boolean(localStatus?.nodeId && node.nodeId === localStatus.nodeId);
              const targetSwitchId = isLocal ? "local" : node.nodeId;
              const isActive = paActiveNodeId === targetSwitchId;
              return (
                <div key={node.nodeId} className="flex items-center justify-between gap-3 px-4 py-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`h-2 w-2 shrink-0 rounded-full ${
                          node.online ? "bg-[var(--status-ok)]" : "bg-[var(--text-muted)]/60"
                        }`}
                      />
                      <span className="truncate text-[13px] font-medium text-[var(--text-primary)]">
                        {node.name || node.nodeId}
                      </span>
                      {isLocal && (
                        <span className="rounded bg-[color-mix(in_srgb,var(--accent-primary)_14%,transparent)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--accent-primary)]">
                          {t("pa.settings.fleetLocalTag")}
                        </span>
                      )}
                      <span className="text-[11px] text-[var(--text-muted)]">
                        {node.online ? t("pa.node.online") : t("pa.node.offline")}
                      </span>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-3 text-[11.5px] text-[var(--text-muted)]">
                      {node.platform && <span>{node.platform}</span>}
                      <span>{t("pa.node.projectsCount", { count: node.projects.length })}</span>
                      {node.runningCount > 0 && (
                        <span className="text-[var(--accent-primary)]">
                          {t("pa.node.runningCount", { count: node.runningCount })}
                        </span>
                      )}
                      {node.pendingApprovalCount > 0 && (
                        <span className="font-medium text-[var(--status-warn)]">
                          {t("pa.node.pendingApprovalsCount", { count: node.pendingApprovalCount })}
                        </span>
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      void paSelectNode(targetSwitchId);
                      setSettingsOpen(false);
                    }}
                    className={`shrink-0 rounded-lg px-3 py-1.5 text-[12px] font-medium transition-colors ${
                      isActive
                        ? "bg-[color-mix(in_srgb,var(--accent-primary)_14%,transparent)] text-[var(--accent-primary)]"
                        : "border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                    }`}
                  >
                    {isActive ? t("pa.settings.fleetActiveBtn") : t("pa.settings.fleetSwitchBtn")}
                  </button>
                </div>
              );
            })
          )}
        </div>
      </SettingSection>
    </div>
  );
};
