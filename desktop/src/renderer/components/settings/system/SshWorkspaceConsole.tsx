import React, { useCallback, useEffect, useRef, useState } from "react";
import { Activity, Loader2, PlugZap, RefreshCw, Unplug } from "lucide-react";
import type {
  SshHostEntry,
  SshWorkspaceConnectParams,
  SshWorkspaceListFilesResult,
  SshWorkspaceState,
  SshWorkspaceStatus
} from "@shared/protocol";
import { getDesktopClient } from "../../../lib/client";
import { useT, type Locale } from "../../../lib/i18n";
import { useDesktopStore } from "../../../store/useDesktopStore";
import {
  SshDegradedNativeCard,
  SshRemoteFileBrowserPanel,
  SshWorkspaceTelemetryGrid
} from "./SshWorkspacePanels";

const STATE_LABEL_KEY: Record<SshWorkspaceState, Parameters<ReturnType<typeof useT>>[0]> = {
  disconnected: "m18.ssh.state.disconnected",
  connecting: "m18.ssh.state.connecting",
  tunneling: "m18.ssh.state.tunneling",
  bootstrapping: "m18.ssh.state.bootstrapping",
  connected: "m18.ssh.state.connected",
  degraded_no_native: "m18.ssh.state.degraded_no_native",
  reconnecting: "m18.ssh.state.reconnecting",
  error: "m18.ssh.state.error"
};

function stateToneClass(state: SshWorkspaceState): string {
  if (state === "connected") return "border-[var(--status-ok)]/40 bg-[var(--status-ok-soft)] text-[var(--status-ok)]";
  if (state === "degraded_no_native") return "border-[var(--status-warn)]/45 bg-[var(--status-warn-soft)] text-[var(--status-warn)]";
  if (state === "error") return "border-[var(--status-danger)]/45 bg-[var(--status-danger)]/10 text-[var(--status-danger)]";
  if (state === "disconnected") return "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)]";
  return "border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] text-[var(--accent-primary)]";
}

/** 校验可选 SSH 端口文本：留空返回 undefined，非空须为 1..65535 整数。 */
export function parseSshPortInput(
  raw: string
): { ok: true; port?: number } | { ok: false } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, port: undefined };
  if (!/^\d+$/.test(trimmed)) return { ok: false };
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    return { ok: false };
  }
  return { ok: true, port: parsed };
}

export interface SshWorkspaceConsoleViewProps {
  locale: Locale;
  sshHosts: readonly SshHostEntry[];
  selectedSshHost?: string | null;
  status: SshWorkspaceStatus | null;
  filesResult: SshWorkspaceListFilesResult | null;
  busyAction: string | null;
  actionError?: string | null;
  hostInput?: string;
  remoteDirInput?: string;
  browsePathInput?: string;
  onConnect: (params: SshWorkspaceConnectParams) => void | Promise<void>;
  onReconnect: () => void | Promise<void>;
  onDisconnect: () => void | Promise<void>;
  onHealthCheck: () => void | Promise<void>;
  onBrowseFiles: (targetPath: string) => void | Promise<void>;
}

/** 统一 SSH 远端工作区生命周期控台核心视图（控制向导、状态徽章与子面板聚合）。 */
export const SshWorkspaceConsoleView: React.FC<SshWorkspaceConsoleViewProps> = ({
  locale,
  sshHosts,
  selectedSshHost,
  status,
  filesResult,
  busyAction,
  actionError,
  hostInput,
  remoteDirInput,
  browsePathInput,
  onConnect,
  onReconnect,
  onDisconnect,
  onHealthCheck,
  onBrowseFiles
}) => {
  const t = useT(locale);
  const [host, setHost] = useState(hostInput ?? status?.host ?? selectedSshHost ?? sshHosts[0]?.alias ?? "");
  const [user, setUser] = useState(status?.user ?? "");
  const [port, setPort] = useState(status?.port ? String(status.port) : "");
  const [remoteDir, setRemoteDir] = useState(remoteDirInput ?? status?.remoteDir ?? "~");
  const [autoReconnect, setAutoReconnect] = useState(status?.autoReconnect ?? true);
  const [installMissing, setInstallMissing] = useState(false);
  const [browsePath, setBrowsePath] = useState(browsePathInput ?? filesResult?.path ?? status?.remoteDir ?? "~");
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    if (!host && selectedSshHost) setHost(selectedSshHost);
  }, [host, selectedSshHost]);

  useEffect(() => {
    if (status?.remoteDir) setBrowsePath(status.remoteDir);
  }, [status?.remoteDir]);

  const currentState: SshWorkspaceState = status?.state ?? "disconnected";
  const isBusy = busyAction !== null;
  const isConnected = currentState === "connected" || currentState === "degraded_no_native";
  const showDegradedCard = currentState === "degraded_no_native" || Boolean(status?.bootstrap && !status.bootstrap.nativeOk);
  const displayedError = localError ?? actionError ?? status?.lastError ?? null;

  return (
    <section
      data-testid="ssh-workspace-console"
      className="space-y-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">{t("m18.ssh.consoleTitle")}</h3>
          <p className="mt-0.5 text-[11.5px] text-[var(--text-muted)]">{t("m18.ssh.consoleDesc")}</p>
        </div>
        <span
          data-testid="ssh-workspace-state-badge"
          data-state={currentState}
          className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${stateToneClass(currentState)}`}
        >
          {t(STATE_LABEL_KEY[currentState])}
        </span>
      </div>

      <div className="grid gap-2.5 sm:grid-cols-2">
        <div className="space-y-1">
          <label htmlFor="m18-ssh-host" className="text-[11px] font-medium text-[var(--text-secondary)]">
            {t("m18.ssh.hostLabel")}
          </label>
          <input
            id="m18-ssh-host"
            list="m18-ssh-host-list"
            value={host}
            onChange={(e) => setHost(e.target.value)}
            placeholder={t("m18.ssh.hostPlaceholder")}
            className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] focus:border-[var(--accent-primary)] focus:outline-none"
          />
          <datalist id="m18-ssh-host-list">
            {sshHosts.map((item) => <option key={item.alias} value={item.alias} />)}
          </datalist>
        </div>
        <div className="space-y-1">
          <label htmlFor="m18-ssh-dir" className="text-[11px] font-medium text-[var(--text-secondary)]">
            {t("m18.ssh.remoteDirLabel")}
          </label>
          <input
            id="m18-ssh-dir"
            value={remoteDir}
            onChange={(e) => setRemoteDir(e.target.value)}
            placeholder={t("m18.ssh.remoteDirPlaceholder")}
            className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] focus:border-[var(--accent-primary)] focus:outline-none"
          />
        </div>
        <div className="space-y-1">
          <label htmlFor="m18-ssh-user" className="text-[11px] font-medium text-[var(--text-secondary)]">
            {t("m18.ssh.userLabel")}
          </label>
          <input
            id="m18-ssh-user"
            value={user}
            onChange={(e) => setUser(e.target.value)}
            placeholder="ubuntu"
            className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] focus:border-[var(--accent-primary)] focus:outline-none"
          />
        </div>
        <div className="space-y-1">
          <label htmlFor="m18-ssh-port" className="text-[11px] font-medium text-[var(--text-secondary)]">
            {t("m18.ssh.portLabel")}
          </label>
          <input
            id="m18-ssh-port"
            value={port}
            onChange={(e) => {
              setPort(e.target.value);
              if (localError) setLocalError(null);
            }}
            placeholder="22"
            className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] focus:border-[var(--accent-primary)] focus:outline-none"
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-[var(--text-secondary)]">
        <div className="flex flex-wrap items-center gap-4">
          <label className="inline-flex cursor-pointer items-center gap-1.5">
            <input type="checkbox" checked={autoReconnect} onChange={(e) => setAutoReconnect(e.target.checked)} />
            <span>{t("m18.ssh.autoReconnectLabel")}</span>
          </label>
          <label className="inline-flex cursor-pointer items-center gap-1.5">
            <input type="checkbox" checked={installMissing} onChange={(e) => setInstallMissing(e.target.checked)} />
            <span>{t("m18.ssh.installMissingLabel")}</span>
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            data-testid="ssh-ws-connect-btn"
            disabled={isBusy || !host.trim()}
            onClick={() => {
              const portCheck = parseSshPortInput(port);
              if (!portCheck.ok) {
                setLocalError(t("m18.ssh.invalidPort"));
                return;
              }
              setLocalError(null);
              void onConnect({
                host: host.trim(),
                remoteDir: remoteDir.trim() || undefined,
                user: user.trim() || undefined,
                port: portCheck.port,
                autoReconnect,
                installMissing
              });
            }}
            className="inline-flex h-7 items-center gap-1 rounded-lg bg-[var(--accent-primary)] px-2.5 text-[11.5px] font-medium text-[var(--accent-ink)] disabled:opacity-50"
          >
            {busyAction === "connect" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <PlugZap className="h-3.5 w-3.5" />}
            <span>{busyAction === "connect" ? t("m18.ssh.connectingBtn") : t("m18.ssh.connectBtn")}</span>
          </button>
          <button
            type="button"
            data-testid="ssh-ws-health-btn"
            disabled={isBusy || !isConnected}
            onClick={() => void onHealthCheck()}
            className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 text-[11.5px] text-[var(--text-primary)] disabled:opacity-45"
          >
            <Activity className="h-3.5 w-3.5" />
            <span>{t("m18.ssh.healthCheckBtn")}</span>
          </button>
          <button
            type="button"
            data-testid="ssh-ws-reconnect-btn"
            disabled={isBusy || !status?.host}
            onClick={() => void onReconnect()}
            className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 text-[11.5px] text-[var(--text-primary)] disabled:opacity-45"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            <span>{t("m18.ssh.reconnectBtn")}</span>
          </button>
          <button
            type="button"
            data-testid="ssh-ws-disconnect-btn"
            disabled={isBusy || currentState === "disconnected"}
            onClick={() => void onDisconnect()}
            className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 text-[11.5px] text-[var(--text-secondary)] disabled:opacity-45"
          >
            <Unplug className="h-3.5 w-3.5" />
            <span>{t("m18.ssh.disconnectBtn")}</span>
          </button>
        </div>
      </div>

      {displayedError && (
        <div className="rounded-lg border border-[var(--status-danger)]/40 bg-[var(--status-danger)]/10 px-3 py-2 text-[11.5px] text-[var(--status-danger)]">
          {t("m18.ssh.errorPrefix")}
          {displayedError}
        </div>
      )}

      {showDegradedCard && <SshDegradedNativeCard locale={locale} diagnosticHint={status?.diagnosticHint} />}

      <SshWorkspaceTelemetryGrid locale={locale} status={status} />

      <SshRemoteFileBrowserPanel
        locale={locale}
        browsePath={browsePath}
        onChangePath={setBrowsePath}
        onBrowseFiles={onBrowseFiles}
        disabled={isBusy || !isConnected}
        filesResult={filesResult}
      />
    </section>
  );
};

export const SshWorkspaceConsole: React.FC = () => {
  const locale = useDesktopStore((s) => s.locale);
  const sshHosts = useDesktopStore((s) => s.sshHosts);
  const selectedSshHost = useDesktopStore((s) => s.selectedSshHost);
  const [status, setStatus] = useState<SshWorkspaceStatus | null>(null);
  const [filesResult, setFilesResult] = useState<SshWorkspaceListFilesResult | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const busyActionRef = useRef<string | null>(null);

  const runAction = useCallback(async (action: string, task: () => Promise<void>) => {
    if (busyActionRef.current) return;
    busyActionRef.current = action;
    setBusyAction(action);
    setActionError(null);
    try {
      await task();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      busyActionRef.current = null;
      setBusyAction(null);
    }
  }, []);

  useEffect(() => {
    const api = getDesktopClient();
    if (typeof api.sshWorkspaceStatus !== "function") return;
    void api.sshWorkspaceStatus({}).then((res) => setStatus(res)).catch(() => undefined);
  }, []);

  return (
    <SshWorkspaceConsoleView
      locale={locale}
      sshHosts={sshHosts}
      selectedSshHost={selectedSshHost}
      status={status}
      filesResult={filesResult}
      busyAction={busyAction}
      actionError={actionError}
      onConnect={(params) =>
        runAction("connect", async () => {
          const api = getDesktopClient();
          const res = await api.sshWorkspaceConnect(params);
          setStatus(res);
          if (res.state === "connected" || res.state === "degraded_no_native") {
            setFilesResult(await api.sshWorkspaceListFiles({ path: res.remoteDir ?? "~" }));
          }
        })
      }
      onReconnect={() =>
        runAction("reconnect", async () => {
          if (status?.host) {
            const api = getDesktopClient();
            const res = await api.sshWorkspaceConnect({ host: status.host, mode: "reconnect" });
            setStatus(res);
            if (res.state === "connected" || res.state === "degraded_no_native") {
              setFilesResult(await api.sshWorkspaceListFiles({ path: res.remoteDir ?? "~" }));
            } else {
              setFilesResult(null);
            }
          }
        })
      }
      onDisconnect={() =>
        runAction("disconnect", async () => {
          setStatus(await getDesktopClient().sshWorkspaceDisconnect({ reason: "user_console" }));
          setFilesResult(null);
        })
      }
      onHealthCheck={() =>
        runAction("health", async () => {
          setStatus(await getDesktopClient().sshWorkspaceStatus({ checkHealth: true }));
        })
      }
      onBrowseFiles={(targetPath) =>
        runAction("browse", async () => {
          setFilesResult(await getDesktopClient().sshWorkspaceListFiles({ path: targetPath }));
        })
      }
    />
  );
};
