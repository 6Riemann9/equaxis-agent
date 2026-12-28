import {
  DEFAULT_EQUAXIS_PACKAGE,
  DEFAULT_MIN_NODE_MAJOR,
  DEFAULT_REMOTE_TUNNEL_SPECS,
  REMOTE_WORKSPACE_CHANNELS,
  STRICT_TUNNEL_LOCAL_HOST,
  STRICT_TUNNEL_REMOTE_HOST,
  buildRecommendedTunnelMappings,
  sanitizeSshRedacted,
  splitSshUserAndHost,
  validateNpmPackageSpec,
  validateRemoteWorkspacePath,
  validateSshConfigPath,
  validateSshHostAlias,
  validateTcpPort
} from "#protocol/ssh-core";
import { listSshHosts } from "#sandbox/ssh-backend";
import {
  bootstrapRemoteRuntime,
  buildRemoteBootstrapScript,
  parseBootstrapProbeOutput
} from "./ssh-remote-workspace/bootstrap.mjs";
import { createSshTunnelManager } from "./ssh-remote-workspace/tunnels.mjs";

export {
  DEFAULT_EQUAXIS_PACKAGE,
  DEFAULT_MIN_NODE_MAJOR,
  DEFAULT_REMOTE_TUNNEL_SPECS,
  REMOTE_WORKSPACE_CHANNELS,
  STRICT_TUNNEL_LOCAL_HOST,
  STRICT_TUNNEL_REMOTE_HOST,
  bootstrapRemoteRuntime,
  buildRecommendedTunnelMappings,
  buildRemoteBootstrapScript,
  createSshTunnelManager,
  parseBootstrapProbeOutput,
  validateNpmPackageSpec,
  validateRemoteWorkspacePath,
  validateSshHostAlias,
  validateTcpPort
};

/**
 * 组合 `#sandbox/ssh-backend` 与 `#protocol/ssh-core` 解析 `~/.ssh/config` 主机详情、远端运行态预检结果与推荐端口映射清单。
 * 安全约束：绝不将私钥路径、私钥内容、口令或令牌写入返回值与日志。
 */
export async function inspectRemoteWorkspaceConnection({
  host,
  remoteDir,
  sshConfigPath,
  execImpl,
  dryRun = false,
  bootstrap = false,
  ports,
  equaxisPackage = DEFAULT_EQUAXIS_PACKAGE,
  minNodeMajor = DEFAULT_MIN_NODE_MAJOR,
  platform = process.platform,
  sshPath = "ssh",
  timeoutMs = 30_000
} = {}) {
  const validatedHost = validateSshHostAlias(host);
  const validatedDir = remoteDir !== undefined ? validateRemoteWorkspacePath(remoteDir) : null;
  const validatedConfigPath = validateSshConfigPath(sshConfigPath);
  const split = splitSshUserAndHost(validatedHost);

  const hosts = listSshHosts(validatedConfigPath);
  const matchedEntry =
    hosts.find((entry) => entry.alias === validatedHost) ??
    hosts.find((entry) => entry.alias === split.host) ??
    null;

  const effectiveUser = split.user ?? matchedEntry?.user ?? null;
  const effectivePort = matchedEntry?.port ?? null;

  const recommendedTunnels = buildRecommendedTunnelMappings({
    host: validatedHost,
    ...(effectiveUser ? { user: effectiveUser } : {}),
    ...(effectivePort ? { port: effectivePort } : {}),
    ...(validatedConfigPath ? { sshConfigPath: validatedConfigPath } : {}),
    ports
  });

  // 不将 matchedEntry.identityFile 透传至 args 或返回结构；显式 sshConfigPath 仅通过 -F 交给 OpenSSH 自主解析
  const runtime = await bootstrapRemoteRuntime({
    host: validatedHost,
    ...(validatedDir !== null ? { remoteDir: validatedDir } : {}),
    ...(effectiveUser ? { user: effectiveUser } : {}),
    ...(effectivePort ? { port: effectivePort } : {}),
    ...(validatedConfigPath ? { sshConfigPath: validatedConfigPath } : {}),
    installNative: Boolean(bootstrap),
    installEquaxis: Boolean(bootstrap),
    probeOnly: !bootstrap,
    equaxisPackage,
    minNodeMajor,
    platform,
    sshPath,
    timeoutMs,
    execImpl,
    dryRun
  });

  const sshConfig = {
    alias: matchedEntry?.alias ?? validatedHost,
    configured: Boolean(matchedEntry),
    configuredHostsCount: hosts.length,
    hostName: matchedEntry?.hostName ?? null,
    user: effectiveUser,
    port: effectivePort ?? 22,
    identityConfigured: Boolean(matchedEntry?.identityFile)
  };

  return sanitizeSshRedacted({
    ok: runtime.ok,
    ready: runtime.ready,
    host: validatedHost,
    remoteDir: runtime.remoteDir ?? validatedDir,
    sshConfig,
    runtime,
    recommendedTunnels
  });
}
