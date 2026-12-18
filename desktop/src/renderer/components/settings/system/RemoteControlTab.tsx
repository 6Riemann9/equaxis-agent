import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { EqIcon } from "../../EquaxisIcons";
import {
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  KeyRound,
  Laptop,
  QrCode,
  Radio,
  RefreshCw,
  Server,
  ShieldCheck,
  Smartphone,
  Terminal,
  Trash2,
  Wifi,
  X
} from "lucide-react";
import { useT } from "../../../lib/i18n";
import { useDesktopStore } from "../../../store/useDesktopStore";
import { QrCodeSvg } from "../../pa/QrCodeSvg";
import { SettingRow, SettingSection, ToggleSwitch } from "../SettingsPrimitives";
import { createPaSettingsTranslator } from "./remote-control-i18n";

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
  const pt = useMemo(() => createPaSettingsTranslator(locale), [locale]);
  const paState = useDesktopStore((s) => s.paState);
  const paLoading = useDesktopStore((s) => s.paLoading);
  const paSaving = useDesktopStore((s) => s.paSaving);
  const paError = useDesktopStore((s) => s.paError);
  const paActiveNodeId = useDesktopStore((s) => s.paActiveNodeId);
  const paActivePairTicket = useDesktopStore((s) => s.paActivePairTicket);
  const paPendingClaim = useDesktopStore((s) => s.paPendingClaim);
  const paPendingPairs = useDesktopStore((s) => s.paPendingPairs);
  const paAuthorizedDevices = useDesktopStore((s) => s.paAuthorizedDevices);
  const paRefreshState = useDesktopStore((s) => s.paRefreshState);
  const paUpdateConfig = useDesktopStore((s) => s.paUpdateConfig);
  const paToggleNodeUplink = useDesktopStore((s) => s.paToggleNodeUplink);
  const paToggleFleetClient = useDesktopStore((s) => s.paToggleFleetClient);
  const paSelectNode = useDesktopStore((s) => s.paSelectNode);
  const paCreatePairTicket = useDesktopStore((s) => s.paCreatePairTicket);
  const paClaimPairCode = useDesktopStore((s) => s.paClaimPairCode);
  const paClearPendingClaim = useDesktopStore((s) => s.paClearPendingClaim);
  const paApprovePair = useDesktopStore((s) => s.paApprovePair);
  const paRejectPair = useDesktopStore((s) => s.paRejectPair);
  const paRefreshDevices = useDesktopStore((s) => s.paRefreshDevices);
  const paRevokeDevice = useDesktopStore((s) => s.paRevokeDevice);
  const paClearError = useDesktopStore((s) => s.paClearError);
  const setSettingsOpen = useDesktopStore((s) => s.setSettingsOpen);

  const [relayUrl, setRelayUrl] = useState("");
  const [nodeName, setNodeName] = useState("");
  const [tokenInput, setTokenInput] = useState("");
  const [reenteringToken, setReenteringToken] = useState(false);
  const [showToken, setShowToken] = useState(false);
  const [savedBanner, setSavedBanner] = useState(false);
  const [copiedTarget, setCopiedTarget] = useState<"pairUrl" | "pairCode" | "mobile" | "join" | null>(
    null
  );
  const [creatingPair, setCreatingPair] = useState(false);
  const [joinCodeInput, setJoinCodeInput] = useState("");
  const [joinRelayInput, setJoinRelayInput] = useState("");
  const [showAdvanced, setShowAdvanced] = useState(false);
  const dirtyRef = useRef(false);
  const copyTimerRef = useRef<number | null>(null);
  const savedTimerRef = useRef<number | null>(null);

  useEffect(() => {
    void paRefreshState().then((st) => {
      if (st?.config?.configured) {
        void paRefreshDevices();
      }
    });
  }, [paRefreshState, paRefreshDevices]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
    };
  }, []);

  const config = paState?.config;
  const localStatus = paState?.localStatus;
  const fleetNodes = paState?.fleet?.nodes ?? [];
  const fleetPendingPairs = paState?.fleet?.pendingPairs ?? [];
  const fleetDevices = paState?.fleet?.devices ?? [];
  const pendingPairs = paPendingPairs.length > 0 ? paPendingPairs : fleetPendingPairs;
  const devices = paAuthorizedDevices.length > 0 ? paAuthorizedDevices : fleetDevices;
  const hasStoredToken = Boolean(config?.hasToken);
  const tokenEditable = !hasStoredToken || reenteringToken;

  useEffect(() => {
    if (!config || dirtyRef.current) return;
    setRelayUrl(config.relayUrl || "");
    setNodeName(config.nodeName || "");
  }, [config]);

  const handleCopy = useCallback(
    async (target: "pairUrl" | "pairCode" | "mobile" | "join", text: string) => {
      const ok = await copyTextToClipboard(text);
      if (!ok) return;
      setCopiedTarget(target);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedTarget((prev) => (prev === target ? null : prev));
      }, 1800);
    },
    []
  );

  const handleSaveNodeName = async (e: React.FormEvent) => {
    e.preventDefault();
    const updated = await paUpdateConfig({ nodeName: nodeName.trim() });
    if (!updated) return;
    dirtyRef.current = false;
    setSavedBanner(true);
    if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
    savedTimerRef.current = window.setTimeout(() => setSavedBanner(false), 2600);
  };

  const handleSaveAdvanced = async (e: React.FormEvent) => {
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
    void paRefreshDevices();
  };

  const handleGeneratePair = async () => {
    setCreatingPair(true);
    try {
      await paCreatePairTicket();
    } finally {
      setCreatingPair(false);
    }
  };

  const handleJoinByCode = async (e: React.FormEvent) => {
    e.preventDefault();
    const code = joinCodeInput.replace(/\D+/g, "").slice(0, 6);
    if (code.length !== 6) return;
    const res = await paClaimPairCode({
      pairCode: code,
      ...(joinRelayInput.trim() ? { relayUrl: joinRelayInput.trim() } : {}),
      ...(nodeName.trim() ? { deviceName: nodeName.trim() } : {})
    });
    if (res.ok) {
      setJoinCodeInput("");
    }
  };

  const renderConnectionBadge = (connected: boolean, connecting: boolean, configured: boolean) => {
    if (!configured) {
      return (
        <span className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-hover)] px-2 py-0.5 text-[11px] text-[var(--text-muted)]">
          <span className="h-1.5 w-1.5 rounded-full bg-[var(--text-muted)]/60" />
          {pt("pa.settings.statusUnconfigured")}
        </span>
      );
    }
    if (connected) {
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-[var(--status-ok-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--status-ok)]">
          <span className="h-1.5 w-1.5 rounded-full bg-[var(--status-ok)]" />
          {pt("pa.settings.statusConnected")}
        </span>
      );
    }
    if (connecting) {
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-[var(--status-warn-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--status-warn)]">
          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--status-warn)]" />
          {pt("pa.settings.statusConnecting")}
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-hover)] px-2 py-0.5 text-[11px] text-[var(--text-muted)]">
        <span className="h-1.5 w-1.5 rounded-full bg-[var(--text-muted)]" />
        {pt("pa.settings.statusDisconnected")}
      </span>
    );
  };

  const tokenDescription = hasStoredToken
    ? pt("pa.settings.tokenDescStored", { mask: config?.tokenMask || "••••••" })
    : pt("pa.settings.tokenDescEmpty");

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

      {/* 待确认配对请求（有设备认领时置顶高亮显示） */}
      {pendingPairs.length > 0 && (
        <SettingSection
          title={pt("pa.settings.pendingPairsSection")}
          description={pt("pa.settings.pendingPairsDesc")}
        >
          <div className="divide-y divide-[var(--border-subtle)]">
            {pendingPairs.map((req) => (
              <div
                key={req.pairId}
                className="flex flex-col gap-3 bg-[color-mix(in_srgb,var(--accent-primary)_7%,transparent)] px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <ShieldCheck className="h-4 w-4 text-[var(--accent-primary)]" />
                    <span className="text-[13px] font-medium text-[var(--text-primary)]">
                      {req.deviceName || req.deviceId}
                    </span>
                    <span className="rounded bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)]">
                      {req.role === "node" ? pt("pa.settings.roleNode") : pt("pa.settings.roleClient")}
                    </span>
                    <span className="rounded-md bg-[var(--accent-primary)]/18 px-2 py-0.5 font-mono text-[12px] font-semibold text-[var(--accent-primary)]">
                      {pt("pa.settings.verifyCodeLabel", { code: req.verifyCode })}
                    </span>
                  </div>
                  {req.platform && (
                    <div className="mt-1 text-[11.5px] text-[var(--text-muted)]">
                      {req.platform} · {req.deviceId}
                    </div>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void paRejectPair(req.pairId)}
                    className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)]"
                  >
                    {pt("pa.settings.rejectBtn")}
                  </button>
                  <button
                    type="button"
                    onClick={() => void paApprovePair(req.pairId)}
                    className="rounded-lg bg-[var(--accent-primary)] px-3 py-1.5 text-[12px] font-medium text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)]"
                  >
                    {pt("pa.settings.approveBtn")}
                  </button>
                </div>
              </div>
            ))}
          </div>
        </SettingSection>
      )}

      {/* 本机在线状态、开关与设备名称 */}
      <SettingSection title={pt("pa.settings.switchesSection")} description={pt("pa.settings.switchesDesc")}>
        <div className="divide-y divide-[var(--border-subtle)]">
          <form onSubmit={(e) => void handleSaveNodeName(e)}>
            <SettingRow
              title={pt("pa.settings.nodeNameLabel")}
              description={pt("pa.settings.nodeNameDesc")}
              icon={<Laptop className="h-4 w-4 text-[var(--text-muted)]" />}
              control={
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={nodeName}
                    onChange={(e) => {
                      dirtyRef.current = true;
                      setNodeName(e.target.value);
                    }}
                    placeholder={pt("pa.settings.nodeNamePlaceholder")}
                    className="w-44 max-w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent-primary)] focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={paSaving}
                    className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                  >
                    {pt("pa.settings.nodeNameSaveBtn")}
                  </button>
                  {savedBanner && <Check className="h-3.5 w-3.5 text-[var(--status-ok)]" />}
                </div>
              }
            />
          </form>

          <div>
            <SettingRow
              title={pt("pa.settings.nodeUplinkTitle")}
              description={pt("pa.settings.nodeUplinkDesc")}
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
                    label={pt("pa.settings.nodeUplinkTitle")}
                    onChange={(enabled) => void paToggleNodeUplink(enabled)}
                  />
                </div>
              }
            />
            {localStatus?.nodeLastError && (
              <div className="px-4 pb-2.5 text-[11.5px] text-[var(--status-danger)]">
                {pt("pa.settings.lastErrorPrefix")}
                {localStatus.nodeLastError}
              </div>
            )}
          </div>

          <div>
            <SettingRow
              title={pt("pa.settings.fleetClientTitle")}
              description={pt("pa.settings.fleetClientDesc")}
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
                    label={pt("pa.settings.fleetClientTitle")}
                    onChange={(enabled) => void paToggleFleetClient(enabled)}
                  />
                </div>
              }
            />
            {localStatus?.clientLastError && (
              <div className="px-4 pb-2.5 text-[11.5px] text-[var(--status-danger)]">
                {pt("pa.settings.lastErrorPrefix")}
                {localStatus.clientLastError}
              </div>
            )}
          </div>
        </div>
      </SettingSection>

      {/* 扫码连接手机 / 生成一次性 6 位码 */}
      <SettingSection
        title={pt("pa.settings.pairMobileSection")}
        description={pt("pa.settings.pairMobileDesc")}
        action={
          config?.configured ? (
            <button
              type="button"
              onClick={() => void handleGeneratePair()}
              disabled={creatingPair}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3 py-1.5 text-[12px] font-medium text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)] disabled:opacity-50"
            >
              <QrCode className="h-3.5 w-3.5" />
              {creatingPair ? pt("pa.settings.pairGeneratingBtn") : pt("pa.settings.pairGenerateBtn")}
            </button>
          ) : null
        }
      >
        <div className="p-4">
          {!config?.configured ? (
            <div className="rounded-lg border border-dashed border-[var(--border-subtle)] px-3.5 py-4 text-[12.5px] text-[var(--text-muted)]">
              {pt("pa.settings.pairEmptyHint")}
            </div>
          ) : paActivePairTicket ? (
            <div className="flex flex-col items-start gap-4 sm:flex-row sm:items-center">
              <div className="shrink-0 rounded-xl border border-[var(--border-subtle)] bg-[#FFFFFF] p-2 shadow-sm">
                <QrCodeSvg
                  value={paActivePairTicket.pairUrl}
                  size={168}
                  ecLevel="M"
                  ariaLabel={pt("pa.settings.qrAriaLabel")}
                />
              </div>
              <div className="min-w-0 flex-1 space-y-2.5">
                <div className="text-[12px] font-medium text-[var(--text-primary)]">
                  {pt("pa.settings.pairCodeLabel")}
                </div>
                <div className="inline-flex items-center gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2 font-mono text-[22px] font-semibold tracking-[0.25em] text-[var(--accent-primary)]">
                  {paActivePairTicket.pairCode}
                </div>
                <div className="text-[11.5px] text-[var(--text-muted)]">
                  {pt("pa.settings.pairExpiresHint")}
                </div>
                <div className="flex flex-wrap items-center gap-2 pt-0.5">
                  <button
                    type="button"
                    onClick={() => void handleCopy("pairCode", paActivePairTicket.pairCode)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                  >
                    {copiedTarget === "pairCode" ? (
                      <>
                        <Check className="h-3.5 w-3.5 text-[var(--status-ok)]" />
                        {pt("pa.settings.copiedBtn")}
                      </>
                    ) : (
                      <>
                        <Copy className="h-3.5 w-3.5" />
                        {pt("pa.settings.pairCopyCodeBtn")}
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleCopy("pairUrl", paActivePairTicket.pairUrl)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                  >
                    {copiedTarget === "pairUrl" ? (
                      <>
                        <Check className="h-3.5 w-3.5 text-[var(--status-ok)]" />
                        {pt("pa.settings.copiedBtn")}
                      </>
                    ) : (
                      <>
                        <Copy className="h-3.5 w-3.5" />
                        {pt("pa.settings.pairCopyUrlBtn")}
                      </>
                    )}
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <div className="rounded-lg border border-dashed border-[var(--border-subtle)] px-3.5 py-4 text-[12.5px] text-[var(--text-muted)]">
              {pt("pa.settings.pairEmptyHint")}
            </div>
          )}
        </div>
      </SettingSection>

      {/* 用 6 位码加入已有舰队 */}
      <SettingSection
        title={pt("pa.settings.pairPeerSection")}
        description={pt("pa.settings.pairPeerDesc")}
      >
        <form onSubmit={(e) => void handleJoinByCode(e)} className="divide-y divide-[var(--border-subtle)]">
          <SettingRow
            title={pt("pa.settings.joinByCodeLabel")}
            description={pt("pa.settings.joinByCodeDesc")}
            icon={<KeyRound className="h-4 w-4 text-[var(--text-muted)]" />}
            control={
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  inputMode="numeric"
                  maxLength={6}
                  value={joinCodeInput}
                  onChange={(e) => setJoinCodeInput(e.target.value.replace(/\D+/g, "").slice(0, 6))}
                  placeholder={pt("pa.settings.joinCodePlaceholder")}
                  className="w-36 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-center font-mono text-[14px] tracking-[0.2em] text-[var(--text-primary)] placeholder:tracking-normal placeholder:text-[12px] placeholder:text-[var(--text-muted)] focus:border-[var(--accent-primary)] focus:outline-none"
                />
                <button
                  type="submit"
                  disabled={paSaving || joinCodeInput.length !== 6}
                  className="rounded-lg bg-[var(--accent-primary)] px-3 py-1.5 text-[12px] font-medium text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)] disabled:opacity-50"
                >
                  {pt("pa.settings.joinSubmitBtn")}
                </button>
              </div>
            }
          />
          <SettingRow
            title={pt("pa.settings.joinRelayOverrideLabel")}
            description={pt("pa.settings.joinRelayOverrideDesc")}
            icon={<Server className="h-4 w-4 text-[var(--text-muted)]" />}
            control={
              <input
                type="url"
                value={joinRelayInput}
                onChange={(e) => setJoinRelayInput(e.target.value)}
                placeholder={config?.defaultRelayUrl || pt("pa.settings.joinRelayOverridePlaceholder")}
                className="w-64 max-w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent-primary)] focus:outline-none"
              />
            }
          />
          {paPendingClaim && (
            <div className="flex items-center justify-between gap-3 bg-[color-mix(in_srgb,var(--accent-primary)_8%,transparent)] px-4 py-3">
              <div className="min-w-0 flex-1">
                <div className="text-[12.5px] font-medium text-[var(--accent-primary)]">
                  {pt("pa.settings.waitingApprovalTitle", { code: paPendingClaim.verifyCode })}
                </div>
                <div className="mt-0.5 text-[11.5px] text-[var(--text-secondary)]">
                  {pt("pa.settings.waitingApprovalDesc")}
                </div>
              </div>
              <button
                type="button"
                onClick={paClearPendingClaim}
                className="shrink-0 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              >
                {pt("pa.settings.cancelClaimBtn")}
              </button>
            </div>
          )}
        </form>
      </SettingSection>

      {/* 已授权设备管理 */}
      {config?.configured && (
        <SettingSection
          title={pt("pa.settings.devicesSection")}
          description={pt("pa.settings.devicesDesc")}
          action={
            <button
              type="button"
              onClick={() => void paRefreshDevices()}
              className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[12px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              {pt("pa.settings.devicesRefreshBtn")}
            </button>
          }
        >
          <div className="divide-y divide-[var(--border-subtle)]">
            {devices.length === 0 ? (
              <div className="px-4 py-4 text-[12.5px] text-[var(--text-muted)]">
                {pt("pa.settings.devicesEmpty")}
              </div>
            ) : (
              devices.map((dev) => (
                <div key={dev.deviceId} className="flex items-center justify-between gap-3 px-4 py-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`h-2 w-2 shrink-0 rounded-full ${
                          dev.online ? "bg-[var(--status-ok)]" : "bg-[var(--text-muted)]/60"
                        }`}
                      />
                      <span className="truncate text-[13px] font-medium text-[var(--text-primary)]">
                        {dev.name || dev.deviceId}
                      </span>
                      <span className="rounded bg-[var(--bg-hover)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)]">
                        {dev.role === "node" ? pt("pa.settings.roleNode") : pt("pa.settings.roleClient")}
                      </span>
                      {dev.platform && (
                        <span className="text-[11px] text-[var(--text-muted)]">{dev.platform}</span>
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void paRevokeDevice(dev.deviceId)}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--status-danger)]/35 bg-[var(--bg-surface)] px-2.5 py-1 text-[12px] text-[var(--status-danger)] transition-colors hover:bg-[var(--status-danger-soft)]"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    {pt("pa.settings.deviceRevokeBtn")}
                  </button>
                </div>
              ))
            )}
          </div>
        </SettingSection>
      )}

      {/* 舰队节点清单 */}
      <SettingSection
        title={pt("pa.settings.fleetSection")}
        description={pt("pa.settings.fleetDesc")}
        action={
          <button
            type="button"
            onClick={() => void paRefreshState()}
            disabled={paLoading}
            className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[12px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${paLoading ? "animate-spin" : ""}`} />
            {pt("pa.settings.fleetRefresh")}
          </button>
        }
      >
        <div className="divide-y divide-[var(--border-subtle)]">
          {fleetNodes.length === 0 ? (
            <div className="px-4 py-5 text-[12.5px] text-[var(--text-muted)]">
              {pt("pa.settings.fleetEmpty")}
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
                          {pt("pa.settings.fleetLocalTag")}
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
                    {isActive ? pt("pa.settings.fleetActiveBtn") : pt("pa.settings.fleetSwitchBtn")}
                  </button>
                </div>
              );
            })
          )}
        </div>
      </SettingSection>

      {/* 默认折叠：自定义 Relay 与手工密钥 / WebRTC / 旧版 CLI */}
      <SettingSection
        title={pt("pa.settings.advancedSection")}
        description={pt("pa.settings.advancedDesc")}
        action={
          <button
            type="button"
            onClick={() => setShowAdvanced((prev) => !prev)}
            className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[12px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            {showAdvanced ? (
              <>
                <ChevronUp className="h-3.5 w-3.5" />
                {pt("pa.settings.advancedToggleHide")}
              </>
            ) : (
              <>
                <ChevronDown className="h-3.5 w-3.5" />
                {pt("pa.settings.advancedToggleShow")}
              </>
            )}
          </button>
        }
      >
        {showAdvanced && (
          <div className="divide-y divide-[var(--border-subtle)]">
            <SettingRow
              title={pt("pa.settings.rtcDirectTitle")}
              description={pt("pa.settings.rtcDirectDesc")}
              icon={<Wifi className="h-4 w-4 text-[var(--text-muted)]" />}
              control={
                <ToggleSwitch
                  checked={config?.rtcDirectEnabled !== false}
                  disabled={paSaving}
                  label={pt("pa.settings.rtcDirectTitle")}
                  onChange={(enabled) => void paUpdateConfig({ rtcDirectEnabled: enabled })}
                />
              }
            />

            <form onSubmit={(e) => void handleSaveAdvanced(e)} className="divide-y divide-[var(--border-subtle)]">
              <SettingRow
                title={pt("pa.settings.relayUrlLabel")}
                description={pt("pa.settings.relayUrlDesc")}
                icon={<Server className="h-4 w-4 text-[var(--text-muted)]" />}
                control={
                  <input
                    type="url"
                    value={relayUrl}
                    onChange={(e) => {
                      dirtyRef.current = true;
                      setRelayUrl(e.target.value);
                    }}
                    placeholder={pt("pa.settings.relayUrlPlaceholder")}
                    className="w-64 max-w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent-primary)] focus:outline-none"
                  />
                }
              />

              <SettingRow
                title={pt("pa.settings.tokenLabel")}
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
                              ? pt("pa.settings.tokenPlaceholderStored")
                              : pt("pa.settings.tokenPlaceholderEmpty")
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
                          {showToken ? <EqIcon name="eye-off" size={14} className="h-3.5 w-3.5" /> : <EqIcon name="eye" size={14} className="h-3.5 w-3.5" />}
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
                          {pt("pa.settings.tokenCancelReenter")}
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
                        {pt("pa.settings.tokenReenter")}
                      </button>
                    </div>
                  )
                }
              />

              <div className="flex items-center justify-end gap-3 px-4 py-3">
                <button
                  type="submit"
                  disabled={paSaving}
                  className="rounded-lg bg-[var(--accent-primary)] px-3.5 py-1.5 text-[12.5px] font-medium text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)] disabled:opacity-50"
                >
                  {paSaving ? pt("pa.settings.savingBtn") : pt("pa.settings.saveBtn")}
                </button>
              </div>
            </form>

            {paState?.joinCommand && (
              <div className="flex flex-col gap-2.5 px-4 py-3 sm:flex-row sm:items-center">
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
                      {pt("pa.settings.copiedBtn")}
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" />
                      {pt("pa.settings.copyBtn")}
                    </>
                  )}
                </button>
              </div>
            )}
          </div>
        )}
      </SettingSection>
    </div>
  );
};
