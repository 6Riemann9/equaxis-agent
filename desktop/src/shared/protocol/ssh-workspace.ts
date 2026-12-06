/**
 * M18-4 统一 SSH 远端工作区生命周期控台协议类型定义。
 */

export type SshWorkspaceState =
  | "disconnected"
  | "connecting"
  | "tunneling"
  | "bootstrapping"
  | "connected"
  | "degraded_no_native"
  | "reconnecting"
  | "error";

export type SshWorkspaceChannel = "file" | "diff" | "pty" | "preview" | (string & {});

export interface SshWorkspaceTunnelStatus {
  id: string;
  channel: SshWorkspaceChannel;
  label: string;
  localHost: string;
  localPort: number;
  remoteHost: string;
  remotePort: number;
  status: "pending" | "active" | "unhealthy" | "closed" | "error";
  healthy: boolean;
  latencyMs: number | null;
  detail?: string | null;
}

export interface SshWorkspaceBootstrapProbe {
  os: string;
  arch: string;
  nodeVersion: string | null;
  nodeOk: boolean;
  equaxisOk: boolean;
  equaxisVersion: string | null;
  nativeOk: boolean;
  nativeAction: string;
  nativeBinary?: string | null;
  missingRequirements: string[];
  diagnosticHint?: string | null;
}

export interface SshWorkspacePtyMeta {
  available: boolean;
  transport: "tunnel" | "ssh-exec" | "unavailable";
  localEndpoint?: string | null;
  remoteShell?: string | null;
  supportsResize: boolean;
  sessionCount: number;
  syncedAt: string | null;
}

export interface SshWorkspaceRemoteFileEntry {
  name: string;
  path: string;
  relPath: string;
  type: "file" | "directory" | "symlink" | "other";
  size?: number;
  mtimeMs?: number;
}

export interface SshWorkspaceConnectParams {
  host?: string;
  remoteDir?: string;
  user?: string;
  port?: number;
  connectTimeoutSec?: number;
  installMissing?: boolean;
  autoReconnect?: boolean;
  mode?: "connect" | "reconnect";
  ports?: Record<string, { localPort?: number; remotePort?: number }>;
}

export interface SshWorkspaceListFilesParams {
  path?: string;
  host?: string;
  limit?: number;
}

export interface SshWorkspaceListFilesResult {
  ok: boolean;
  host: string;
  path: string;
  entries: SshWorkspaceRemoteFileEntry[];
  truncated: boolean;
  source: "native-tunnel" | "ssh-ls" | "unavailable";
  error?: string;
}

export interface SshWorkspaceTransitionRecord {
  from: SshWorkspaceState;
  to: SshWorkspaceState;
  at: string;
  reason?: string;
}

export interface SshWorkspaceStatus {
  state: SshWorkspaceState;
  host: string | null;
  user?: string | null;
  port?: number | null;
  remoteDir: string | null;
  connectedAt: string | null;
  updatedAt: string;
  lastHealthCheckAt: string | null;
  tunnelHealthy: boolean;
  tunnels: SshWorkspaceTunnelStatus[];
  bootstrap: SshWorkspaceBootstrapProbe | null;
  ptySync: SshWorkspacePtyMeta;
  reconnectAttempts: number;
  maxReconnectAttempts: number;
  nextReconnectDelayMs: number | null;
  autoReconnect: boolean;
  degradedReason?: string | null;
  diagnosticHint?: string | null;
  lastError?: string | null;
  transitionHistory: SshWorkspaceTransitionRecord[];
}
