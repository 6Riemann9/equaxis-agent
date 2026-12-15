import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  PaDesktopConfig,
  PaFleetState,
  PaLocalStatus,
  PaNodeProject
} from "../../shared/protocol.js";
import { DEFAULT_PA_RELAY_URL } from "./pairing.js";
import {
  type PaDesktopSettingsFile,
  type PaFleetRuntimeHost,
  type PaRawNodeConfig,
  type PaRelayConfigModule,
  maskToken,
  quoteCliArg,
  readRegisteredProjectsCached
} from "./shared.js";

/** 解析桌面端 pa-desktop.json 文件路径 */
export function resolvePaDesktopFile(
  configMod: PaRelayConfigModule,
  env: NodeJS.ProcessEnv
): string {
  const home = configMod.resolvePaHomeDir(env);
  return path.join(home, ".equaxis", "pa-desktop.json");
}

/** 读取桌面端自动连网与 WebRTC 偏好配置 */
export function readPaDesktopSettingsFile(
  configMod: PaRelayConfigModule,
  env: NodeJS.ProcessEnv
): PaDesktopSettingsFile {
  const file = resolvePaDesktopFile(configMod, env);
  try {
    const raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw) as Partial<PaDesktopSettingsFile>;
    return {
      version: 1,
      autoConnectNode: typeof parsed.autoConnectNode === "boolean" ? parsed.autoConnectNode : true,
      autoConnectClient:
        typeof parsed.autoConnectClient === "boolean" ? parsed.autoConnectClient : true,
      rtcDirectEnabled:
        typeof parsed.rtcDirectEnabled === "boolean" ? parsed.rtcDirectEnabled : true,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : undefined
    };
  } catch {
    // catch-ok: absent or unreadable pa-desktop.json falls back to default auto-connect flags
    return { version: 1, autoConnectNode: true, autoConnectClient: true, rtcDirectEnabled: true };
  }
}

/** 原子更新桌面端 pa-desktop.json 开关配置 */
export function writePaDesktopSettingsFile(
  configMod: PaRelayConfigModule,
  env: NodeJS.ProcessEnv,
  patch: Partial<Pick<PaDesktopSettingsFile, "autoConnectNode" | "autoConnectClient" | "rtcDirectEnabled">>
): PaDesktopSettingsFile {
  const current = readPaDesktopSettingsFile(configMod, env);
  const next: PaDesktopSettingsFile = {
    version: 1,
    autoConnectNode:
      patch.autoConnectNode !== undefined ? Boolean(patch.autoConnectNode) : current.autoConnectNode,
    autoConnectClient:
      patch.autoConnectClient !== undefined
        ? Boolean(patch.autoConnectClient)
        : current.autoConnectClient,
    rtcDirectEnabled:
      patch.rtcDirectEnabled !== undefined
        ? Boolean(patch.rtcDirectEnabled)
        : current.rtcDirectEnabled !== false,
    updatedAt: new Date().toISOString()
  };
  const file = resolvePaDesktopFile(configMod, env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  return next;
}

/** 收集本机已注册与自动发现的有效项目列表 */
export async function collectLocalProjectsHelper(
  host: PaFleetRuntimeHost,
  configMod: PaRelayConfigModule,
  env: NodeJS.ProcessEnv,
  extraProjects: unknown[] = [],
  allowStaleIfInflight = false
): Promise<PaNodeProject[]> {
  const registered = await readRegisteredProjectsCached(host, { allowStaleIfInflight });
  const combined: Array<{ name: string; path: string }> = registered
    .filter((p) => p && typeof p.path === "string" && p.path.trim() && p.exists !== false)
    .map((p) => ({ name: p.name, path: p.path }));
  return configMod.discoverLocalProjects({
    cwd: host.defaultCwd,
    extraProjects: [...combined, ...(Array.isArray(extraProjects) ? extraProjects : [])],
    env
  });
}

/** 读取整合后的 PA 节点与桌面端公共配置 */
export async function readFullPaConfigHelper(params: {
  host: PaFleetRuntimeHost;
  configMod: PaRelayConfigModule;
  env: NodeJS.ProcessEnv;
  allowStaleProjects?: boolean;
}): Promise<{
  rawNode: PaRawNodeConfig | null;
  desktop: PaDesktopSettingsFile;
  publicConfig: PaDesktopConfig;
  mobileUrl: string | null;
  joinCommand: string | null;
  activeDeviceId: string;
  activeApprovalSecret: string;
}> {
  const rawNode = params.configMod.readPaNodeConfig(params.env);
  const desktop = readPaDesktopSettingsFile(params.configMod, params.env);
  const projects = await collectLocalProjectsHelper(
    params.host,
    params.configMod,
    params.env,
    rawNode?.projects ?? [],
    Boolean(params.allowStaleProjects)
  );

  const relayUrl = typeof rawNode?.relayUrl === "string" ? rawNode.relayUrl.trim().replace(/\/+$/, "") : "";
  const token = typeof rawNode?.token === "string" ? rawNode.token.trim() : "";
  const nodeId = typeof rawNode?.nodeId === "string" ? rawNode.nodeId.trim() : "";
  const nodeName =
    (typeof rawNode?.nodeName === "string" && rawNode.nodeName.trim()) ||
    os.hostname() ||
    "Equaxis Node";
  const activeDeviceId = typeof rawNode?.deviceId === "string" ? rawNode.deviceId.trim() : "";
  const activeApprovalSecret =
    typeof rawNode?.approvalSecret === "string" ? rawNode.approvalSecret.trim() : "";
  const configured = Boolean(relayUrl && token);

  const mobileUrl = configured ? `${relayUrl}/#token=${encodeURIComponent(token)}` : null;
  const joinCommand = configured
    ? `node scripts/equaxis.mjs pa link --relay ${quoteCliArg(relayUrl)} --token ${quoteCliArg(token)} --name ${quoteCliArg(nodeName)}`
    : null;

  const publicConfig: PaDesktopConfig = {
    configured,
    nodeId,
    nodeName,
    relayUrl,
    hasToken: Boolean(token),
    tokenMask: maskToken(token),
    ...(activeDeviceId ? { deviceId: activeDeviceId } : {}),
    defaultRelayUrl: DEFAULT_PA_RELAY_URL,
    projects,
    autoConnectNode: desktop.autoConnectNode,
    autoConnectClient: desktop.autoConnectClient,
    rtcDirectEnabled: desktop.rtcDirectEnabled !== false,
    ...(rawNode?.updatedAt ? { updatedAt: rawNode.updatedAt } : {})
  };

  return {
    rawNode,
    desktop,
    publicConfig,
    mobileUrl,
    joinCommand,
    activeDeviceId,
    activeApprovalSecret
  };
}

/** 构造 PA 本机双向运行态摘要 */
export function buildLocalPaStatusHelper(params: {
  publicConfig: PaDesktopConfig;
  fleetState: PaFleetState;
  nodeConnected: boolean;
  nodeConnecting: boolean;
  nodeLastError: string | null;
  clientConnected: boolean;
  clientConnecting: boolean;
  clientLastError: string | null;
  cachedProjectsCount: number;
  lastSnapshotAt: string | null;
}): PaLocalStatus {
  const snapNodes = params.fleetState.nodes.find((n) => n.nodeId === params.publicConfig.nodeId);
  return {
    nodeConnected: params.nodeConnected,
    nodeConnecting: params.nodeConnecting,
    nodeLastError: params.nodeLastError,
    clientConnected: params.clientConnected,
    clientConnecting: params.clientConnecting,
    clientLastError: params.clientLastError,
    nodeId: params.publicConfig.nodeId,
    nodeName: params.publicConfig.nodeName,
    relayUrl: params.publicConfig.relayUrl,
    configured: params.publicConfig.configured,
    runningSessionsCount: snapNodes?.runningCount ?? 0,
    pendingApprovalCount: snapNodes?.pendingApprovalCount ?? 0,
    registeredProjectsCount:
      params.publicConfig.projects.length > 0
        ? params.publicConfig.projects.length
        : params.cachedProjectsCount,
    lastSnapshotAt: params.lastSnapshotAt
  };
}
