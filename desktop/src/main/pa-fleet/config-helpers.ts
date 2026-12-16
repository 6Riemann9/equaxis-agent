import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  PaAuthorizedDevice,
  PaDesktopConfig,
  PaDesktopConfigUpdateInput,
  PaFleetState,
  PaLocalStatus,
  PaNodeProject,
  PaNodeSummary,
  PaOfflineQueueItem,
  PaPendingPairRequest
} from "../../shared/protocol.js";
import { DEFAULT_PA_RELAY_URL } from "./pairing.js";
import {
  type PaDesktopSettingsFile,
  type PaFleetRuntimeHost,
  type PaRawNodeConfig,
  type PaRelayConfigModule,
  maskToken,
  normalizeRelayHttpUrl,
  quoteCliArg,
  readRegisteredProjectsCached,
  scrubValueSecrets
} from "./shared.js";

/**
 * 原子选择重连凭证：仅当最新配置同时包含非空 relayUrl 与 token 时整体切换，
 * 任一字段缺失则整组回退至 fallback，严禁混用新中继地址与旧令牌。
 */
export function selectReconnectCredentials<T extends { relayUrl: string; token: string }>(
  latest: T | null | undefined,
  fallback: T
): T {
  if (
    latest &&
    typeof latest.relayUrl === "string" &&
    latest.relayUrl.trim() !== "" &&
    typeof latest.token === "string" &&
    latest.token.trim() !== ""
  ) {
    return latest;
  }
  return fallback;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 清洗错误文本中的单条或多条敏感凭据（兼容单字符串或可含空值的数组），
 * 先对非空凭据做单趟最长优先替换，再经通用密钥脱敏规则兜底。
 */
export function sanitizeErrorText(
  err: unknown,
  secrets: string | ReadonlyArray<string | null | undefined> = ""
): string {
  const raw = err instanceof Error ? err.message : String(err ?? "Unknown error");
  const list = Array.isArray(secrets) ? secrets : [secrets];
  const normalized = Array.from(
    new Set(
      list
        .filter((item): item is string => typeof item === "string" && item.trim() !== "")
        .flatMap((item) => {
          const trimmed = item.trim();
          return trimmed === item ? [item] : [item, trimmed];
        })
    )
  ).sort((a, b) => b.length - a.length);
  let preScrubbed = raw;
  if (normalized.length > 0) {
    const re = new RegExp(normalized.map(escapeRegExp).join("|"), "g");
    preScrubbed = preScrubbed.replace(re, "[REDACTED:pa_token]");
  }
  return String(scrubValueSecrets(preScrubbed, normalized, 0, false)).slice(0, 600);
}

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

/** 计算并原子持久化 PA 节点与桌面开关配置更新 */
export async function persistPaConfigUpdateHelper(params: {
  host: PaFleetRuntimeHost;
  configMod: PaRelayConfigModule;
  env: NodeJS.ProcessEnv;
  input: PaDesktopConfigUpdateInput;
  canPatchNodeAuto: () => boolean;
  canPatchClientAuto: () => boolean;
  shouldAbort: () => boolean;
}): Promise<{
  aborted: boolean;
  saved?: ReturnType<PaRelayConfigModule["writePaNodeConfig"]>;
  desktop?: PaDesktopSettingsFile;
}> {
  const { configMod, env, input } = params;
  const rawNode = configMod.readPaNodeConfig(env);
  const nextRelay =
    input.relayUrl !== undefined
      ? normalizeRelayHttpUrl(String(input.relayUrl))
      : (rawNode?.relayUrl ?? "");
  const nextToken =
    input.token !== undefined && String(input.token).trim() !== ""
      ? String(input.token).trim()
      : (rawNode?.token ?? "");
  const nextNodeId =
    input.nodeId !== undefined && String(input.nodeId).trim() !== ""
      ? String(input.nodeId).trim()
      : (rawNode?.nodeId ?? "");
  const nextNodeName =
    input.nodeName !== undefined && String(input.nodeName).trim() !== ""
      ? String(input.nodeName).trim()
      : (rawNode?.nodeName || os.hostname() || "Equaxis Node");
  const nextProjects =
    Array.isArray(input.projects) && input.projects.length > 0
      ? input.projects
      : await collectLocalProjectsHelper(params.host, configMod, env, rawNode?.projects ?? []);
  if (params.shouldAbort()) {
    return { aborted: true };
  }
  const nextDeviceId =
    input.deviceId !== undefined && String(input.deviceId).trim() !== ""
      ? String(input.deviceId).trim()
      : (rawNode?.deviceId ?? "");
  if (params.shouldAbort()) {
    return { aborted: true };
  }
  const saved = configMod.writePaNodeConfig(
    {
      nodeId: nextNodeId,
      nodeName: nextNodeName,
      relayUrl: nextRelay,
      token: nextToken,
      ...(nextDeviceId ? { deviceId: nextDeviceId } : {}),
      ...(rawNode?.approvalSecret ? { approvalSecret: rawNode.approvalSecret } : {}),
      projects: nextProjects
    },
    env
  );
  if (params.shouldAbort()) {
    return { aborted: true };
  }
  const desktopPatch: Partial<
    Pick<PaDesktopSettingsFile, "autoConnectNode" | "autoConnectClient" | "rtcDirectEnabled">
  > = {};
  if (input.autoConnectNode !== undefined && params.canPatchNodeAuto()) {
    desktopPatch.autoConnectNode = Boolean(input.autoConnectNode);
  }
  if (input.autoConnectClient !== undefined && params.canPatchClientAuto()) {
    desktopPatch.autoConnectClient = Boolean(input.autoConnectClient);
  }
  if (input.rtcDirectEnabled !== undefined) {
    desktopPatch.rtcDirectEnabled = Boolean(input.rtcDirectEnabled);
  }
  const desktop =
    Object.keys(desktopPatch).length > 0
      ? writePaDesktopSettingsFile(configMod, env, desktopPatch)
      : readPaDesktopSettingsFile(configMod, env);
  return { aborted: false, saved, desktop };
}

/** 基于最新 fleet_state 帧组装舰队快照与本地状态载荷 */
export function buildFleetStateUpdateHelper(params: {
  connected: boolean;
  connecting: boolean;
  relayUrl: string;
  prevCaps?: string[];
  relayCapabilities?: string[];
  nodes: PaNodeSummary[];
  offlineQueue: PaOfflineQueueItem[];
  pendingPairs: PaPendingPairRequest[];
  devices: PaAuthorizedDevice[];
  activeNodeId: string;
  activeNodeName: string;
  activeToken: string;
  activeDeviceId: string;
  nodeConnected: boolean;
  nodeConnecting: boolean;
  nodeLastError: string | null;
  clientLastError: string | null;
  cachedProjectsCount: number;
  lastSnapshotAt: string | null;
}): { fleetState: PaFleetState; localStatus: PaLocalStatus } {
  const nextCaps = params.relayCapabilities ?? params.prevCaps;
  const fleetState: PaFleetState = {
    connected: params.connected,
    connecting: params.connecting,
    relayUrl: params.relayUrl,
    lastError: null,
    ...(nextCaps ? { relayCapabilities: nextCaps } : {}),
    pendingPairs: params.pendingPairs,
    devices: params.devices,
    nodes: params.nodes,
    offlineQueue: params.offlineQueue,
    updatedAt: new Date().toISOString()
  };
  const publicConfig: PaDesktopConfig = {
    configured: Boolean(params.relayUrl && params.activeToken),
    nodeId: params.activeNodeId,
    nodeName: params.activeNodeName,
    relayUrl: params.relayUrl,
    hasToken: Boolean(params.activeToken),
    tokenMask: maskToken(params.activeToken),
    ...(params.activeDeviceId ? { deviceId: params.activeDeviceId } : {}),
    projects: [],
    autoConnectNode: true,
    autoConnectClient: true
  };
  const localStatus = buildLocalPaStatusHelper({
    publicConfig,
    fleetState,
    nodeConnected: params.nodeConnected,
    nodeConnecting: params.nodeConnecting,
    nodeLastError: params.nodeLastError,
    clientConnected: params.connected,
    clientConnecting: params.connecting,
    clientLastError: params.clientLastError,
    cachedProjectsCount: params.cachedProjectsCount,
    lastSnapshotAt: params.lastSnapshotAt
  });
  return { fleetState, localStatus };
}
