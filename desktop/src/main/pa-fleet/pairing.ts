import crypto from "node:crypto";
import os from "node:os";
import type {
  PaAuthorizedDevice,
  PaDeviceRole,
  PaNodeProject,
  PaPairingTicket,
  PaPendingPairRequest
} from "../../shared/protocol.js";
import {
  type PaRawNodeConfig,
  type PaRelayConfigModule,
  normalizeRelayHttpUrl,
  sanitizeErrorText
} from "./shared.js";

/** 默认官方中继地址（仅用于未配置 Relay 时的新手免手填默认值，绝不覆盖用户已有配置） */
export const DEFAULT_PA_RELAY_URL = "https://equaxis-pa-relay.woshilibai678.workers.dev";

function buildRelayHttpEndpoint(
  rawRelayUrl: string,
  pathname: string,
  query?: Record<string, string | undefined>
): string {
  const base = normalizeRelayHttpUrl(rawRelayUrl);
  if (!base) {
    throw new Error("PA Relay URL is required");
  }
  const url = new URL(`${base}${pathname.startsWith("/") ? pathname : `/${pathname}`}`);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== "") url.searchParams.set(k, v);
    }
  }
  return url.toString();
}

function buildAuthHeaders(token: string, jsonBody = false): Record<string, string> {
  const headers: Record<string, string> = {};
  if (jsonBody) headers["Content-Type"] = "application/json";
  const clean = String(token ?? "").trim();
  if (clean) {
    headers.Authorization = `Bearer ${clean}`;
    headers["X-Equaxis-Token"] = clean;
  }
  return headers;
}

async function readJsonResponse<T = Record<string, unknown>>(
  res: Response,
  fallbackError: string
): Promise<T & { ok?: boolean; error?: string }> {
  let data: (T & { ok?: boolean; error?: string }) | null = null;
  try {
    data = (await res.json()) as T & { ok?: boolean; error?: string };
  } catch {
    // catch-ok: 非 JSON 错误体回退到 HTTP 状态码提示
    data = null;
  }
  if (!res.ok || data?.ok === false) {
    throw new Error(data?.error || `${fallbackError} (HTTP ${res.status})`);
  }
  return (data ?? {}) as T & { ok?: boolean; error?: string };
}

/** 在已授权电脑端生成一次性 6 位配对码与扫码链接 */
export async function createPairingTicketHttp(params: {
  relayUrl: string;
  token: string;
  ttlMs?: number;
  createdByDeviceId?: string;
}): Promise<PaPairingTicket> {
  const endpoint = buildRelayHttpEndpoint(params.relayUrl, "/api/pair/create");
  const res = await fetch(endpoint, {
    method: "POST",
    headers: buildAuthHeaders(params.token, true),
    body: JSON.stringify({
      ...(params.ttlMs !== undefined ? { ttlMs: params.ttlMs } : {}),
      ...(params.createdByDeviceId ? { createdByDeviceId: params.createdByDeviceId } : {})
    })
  });
  const data = await readJsonResponse<PaPairingTicket>(res, "Failed to create pairing ticket");
  return {
    pairId: String(data.pairId ?? ""),
    pairCode: String(data.pairCode ?? ""),
    pairUrl: String(data.pairUrl ?? ""),
    expiresAt: String(data.expiresAt ?? ""),
    maxAttempts: Number(data.maxAttempts ?? 5)
  };
}

/** 认领 6 位配对码，返回等待受信任端核验的 4 位验证码 */
export async function claimPairingCodeHttp(params: {
  relayUrl: string;
  pairCode: string;
  deviceId: string;
  deviceName: string;
  role: PaDeviceRole | "desktop";
  platform: string;
  publicKey?: string;
}): Promise<{
  ok: true;
  pairId: string;
  status: string;
  verifyCode: string;
  claimSecret?: string;
  expiresAt: string;
}> {
  const endpoint = buildRelayHttpEndpoint(params.relayUrl, "/api/pair/claim");
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      pairCode: String(params.pairCode ?? "").trim(),
      deviceId: String(params.deviceId ?? "").trim(),
      deviceName: String(params.deviceName ?? "").trim(),
      role: params.role,
      platform: params.platform,
      ...(params.publicKey ? { publicKey: params.publicKey } : {})
    })
  });
  const data = await readJsonResponse<{
    pairId: string;
    status: string;
    verifyCode: string;
    claimSecret?: string;
    expiresAt: string;
  }>(res, "Failed to claim pairing code");
  return {
    ok: true,
    pairId: String(data.pairId ?? ""),
    status: String(data.status ?? "claimed"),
    verifyCode: String(data.verifyCode ?? ""),
    ...(typeof data.claimSecret === "string" && data.claimSecret ? { claimSecret: data.claimSecret } : {}),
    expiresAt: String(data.expiresAt ?? "")
  };
}

export interface PairStatusPollResult {
  status: "pending" | "claimed" | "approved" | "rejected" | "expired" | "consumed";
  deviceId?: string;
  name?: string;
  role?: PaDeviceRole | "desktop";
  deviceToken?: string;
  approvalSecret?: string;
  relayCapabilities?: string[];
  error?: string;
}

/** 查询一次配对审批状态（审批通过后只允许消费一次 deviceToken/approvalSecret） */
export async function readPairingStatusOnceHttp(params: {
  relayUrl: string;
  pairId: string;
  deviceId: string;
  claimSecret?: string;
}): Promise<PairStatusPollResult> {
  const endpoint = buildRelayHttpEndpoint(params.relayUrl, "/api/pair/status", {
    pairId: params.pairId,
    deviceId: params.deviceId
  });
  const headers: Record<string, string> = {};
  if (params.claimSecret) {
    headers["X-Equaxis-Claim-Secret"] = params.claimSecret;
  }
  const res = await fetch(endpoint, { method: "GET", headers });
  let data: (PairStatusPollResult & { ok?: boolean; error?: string }) | null = null;
  try {
    data = (await res.json()) as PairStatusPollResult & { ok?: boolean; error?: string };
  } catch {
    // catch-ok: 状态查询返回非 JSON 时视作网络/网关瞬态异常
    throw new Error(`Pairing status check failed (HTTP ${res.status})`);
  }
  if (!res.ok) {
    throw new Error(data?.error || `Pairing status check failed (HTTP ${res.status})`);
  }
  return {
    status: (data?.status ?? "pending") as PairStatusPollResult["status"],
    ...(data?.deviceId ? { deviceId: data.deviceId } : {}),
    ...(data?.name ? { name: data.name } : {}),
    ...(data?.role ? { role: data.role } : {}),
    ...(data?.deviceToken ? { deviceToken: data.deviceToken } : {}),
    ...(data?.approvalSecret ? { approvalSecret: data.approvalSecret } : {}),
    ...(Array.isArray(data?.relayCapabilities) ? { relayCapabilities: data.relayCapabilities } : {}),
    ...(data?.error ? { error: data.error } : {})
  };
}

/** 在已授权端批准待确认的配对请求 */
export async function approvePairingHttp(params: {
  relayUrl: string;
  token: string;
  pairId: string;
}): Promise<{ ok: true; device?: PaAuthorizedDevice }> {
  const endpoint = buildRelayHttpEndpoint(params.relayUrl, "/api/pair/approve");
  const res = await fetch(endpoint, {
    method: "POST",
    headers: buildAuthHeaders(params.token, true),
    body: JSON.stringify({ pairId: String(params.pairId ?? "").trim() })
  });
  const data = await readJsonResponse<{ device?: PaAuthorizedDevice }>(
    res,
    "Failed to approve pairing request"
  );
  return {
    ok: true,
    ...(data.device ? { device: data.device } : {})
  };
}

/** 在已授权端拒绝待确认的配对请求 */
export async function rejectPairingHttp(params: {
  relayUrl: string;
  token: string;
  pairId: string;
}): Promise<{ ok: true }> {
  const endpoint = buildRelayHttpEndpoint(params.relayUrl, "/api/pair/reject");
  const res = await fetch(endpoint, {
    method: "POST",
    headers: buildAuthHeaders(params.token, true),
    body: JSON.stringify({ pairId: String(params.pairId ?? "").trim() })
  });
  await readJsonResponse(res, "Failed to reject pairing request");
  return { ok: true };
}

/** 拉取已授权设备列表与待批准请求 */
export async function listAuthorizedDevicesHttp(params: {
  relayUrl: string;
  token: string;
}): Promise<{ devices: PaAuthorizedDevice[]; pendingPairs: PaPendingPairRequest[] }> {
  const endpoint = buildRelayHttpEndpoint(params.relayUrl, "/api/devices");
  const res = await fetch(endpoint, {
    method: "GET",
    headers: buildAuthHeaders(params.token, false)
  });
  const data = await readJsonResponse<{
    devices?: PaAuthorizedDevice[];
    pendingPairs?: PaPendingPairRequest[];
  }>(res, "Failed to list authorized devices");
  return {
    devices: Array.isArray(data.devices) ? data.devices : [],
    pendingPairs: Array.isArray(data.pendingPairs) ? data.pendingPairs : []
  };
}

/** 撤销已授权设备并由 Relay 立即踢线 */
export async function revokeAuthorizedDeviceHttp(params: {
  relayUrl: string;
  token: string;
  deviceId: string;
}): Promise<{ ok: true; deviceId: string }> {
  const endpoint = buildRelayHttpEndpoint(params.relayUrl, "/api/devices/revoke");
  const res = await fetch(endpoint, {
    method: "POST",
    headers: buildAuthHeaders(params.token, true),
    body: JSON.stringify({ deviceId: String(params.deviceId ?? "").trim() })
  });
  const data = await readJsonResponse<{ deviceId?: string }>(res, "Failed to revoke device");
  return {
    ok: true,
    deviceId: String(data.deviceId ?? params.deviceId)
  };
}

/** 轮询等待配对审批结果并一次性消费凭证 */
export async function waitForPairingApprovalHttp(params: {
  relayUrl: string;
  pairId: string;
  deviceId: string;
  claimSecret?: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
  signal?: AbortSignal;
}): Promise<{
  approved: boolean;
  status: string;
  deviceId?: string;
  deviceToken?: string;
  approvalSecret?: string;
  error?: string;
}> {
  const timeoutMs = Math.max(2_000, Number(params.timeoutMs ?? 120_000));
  const pollIntervalMs = Math.max(150, Math.min(2_000, Number(params.pollIntervalMs ?? 500)));
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (params.signal?.aborted) {
      return { approved: false, status: "aborted", error: "Pairing cancelled" };
    }
    try {
      const st = await readPairingStatusOnceHttp({
        relayUrl: params.relayUrl,
        pairId: params.pairId,
        deviceId: params.deviceId,
        claimSecret: params.claimSecret
      });
      if (st.status === "approved" && st.deviceToken) {
        return {
          approved: true,
          status: "approved",
          deviceId: st.deviceId || params.deviceId,
          deviceToken: st.deviceToken,
          ...(st.approvalSecret ? { approvalSecret: st.approvalSecret } : {})
        };
      }
      if (st.status === "rejected" || st.status === "expired" || st.status === "consumed") {
        return {
          approved: false,
          status: st.status,
          error: st.error || `Pairing ${st.status}`
        };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("404") || msg.includes("410")) {
        return { approved: false, status: "expired", error: msg };
      }
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, pollIntervalMs);
      timer.unref?.();
    });
  }
  return { approved: false, status: "timeout", error: "Pairing approval timed out" };
}

/** 电脑端认领 6 位配对码并在批准后自动落盘凭证、拉起双向连接 */
export async function executeNodePairClaim(params: {
  configMod: PaRelayConfigModule;
  rawNode: PaRawNodeConfig | null;
  env: NodeJS.ProcessEnv;
  collectProjects: (extra: unknown[]) => Promise<PaNodeProject[]>;
  canCommitConfig?: () => boolean;
  pairCode: string;
  relayUrl?: string;
  deviceName?: string;
  waitForApproval?: boolean;
  timeoutMs?: number;
  controllers: Set<AbortController>;
  onApproved: (savedConfig: PaRawNodeConfig) => Promise<void>;
  onBackgroundError: (errorMsg: string) => void;
}): Promise<{
  ok: boolean;
  pairId: string;
  verifyCode: string;
  expiresAt: string;
  approved?: boolean;
  deviceId?: string;
  error?: string;
}> {
  const relayUrl = normalizeRelayHttpUrl(
    params.relayUrl || params.rawNode?.relayUrl || DEFAULT_PA_RELAY_URL
  );
  const slug = os.hostname().toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 20) || "node";
  const nodeId = params.rawNode?.nodeId || `${slug}-${crypto.randomBytes(3).toString("hex")}`;
  const deviceId = params.rawNode?.deviceId || nodeId;
  const nodeName =
    params.deviceName?.trim() || params.rawNode?.nodeName || os.hostname() || "Equaxis Node";

  const claim = await claimPairingCodeHttp({
    relayUrl,
    pairCode: params.pairCode,
    deviceId,
    deviceName: nodeName,
    role: "desktop",
    platform: process.platform
  });

  const controller = new AbortController();
  params.controllers.add(controller);
  const waitTask = waitForPairingApprovalHttp({
    relayUrl,
    pairId: claim.pairId,
    deviceId,
    claimSecret: claim.claimSecret,
    timeoutMs: params.timeoutMs,
    signal: controller.signal
  })
    .then(async (res) => {
      if (!res.approved || !res.deviceToken) return res;
      const projects = await params.collectProjects(params.rawNode?.projects ?? []);
      if (params.canCommitConfig && !params.canCommitConfig()) {
        return { ...res, approved: false, error: "Stale pairing approval discarded" };
      }
      const finalId = res.deviceId || deviceId;
      const saved = params.configMod.writePaNodeConfig(
        {
          nodeId: finalId,
          deviceId: finalId,
          nodeName,
          relayUrl,
          token: res.deviceToken,
          ...(res.approvalSecret ? { approvalSecret: res.approvalSecret } : {}),
          projects
        },
        params.env
      );
      await params.onApproved(saved.config);
      return res;
    })
    .finally(() => {
      params.controllers.delete(controller);
    });

  if (params.waitForApproval) {
    const done = await waitTask;
    return {
      ok: done.approved,
      pairId: claim.pairId,
      verifyCode: claim.verifyCode,
      expiresAt: claim.expiresAt,
      approved: done.approved,
      deviceId: done.deviceId ?? deviceId,
      ...(done.error ? { error: done.error } : {})
    };
  }

  void waitTask.catch((err) => {
    params.onBackgroundError(
      sanitizeErrorText(err, [params.rawNode?.token ?? "", params.rawNode?.approvalSecret ?? ""])
    );
  });
  return {
    ok: true,
    pairId: claim.pairId,
    verifyCode: claim.verifyCode,
    expiresAt: claim.expiresAt,
    approved: false,
    deviceId
  };
}

/** 提取 Relay 配对/设备管理所需的已配置凭据与设备 ID */
export function resolveRelayAdminCreds(
  rawNode: PaRawNodeConfig | null,
  relayOverride?: string
): { relayUrl: string; token: string; deviceId: string } {
  const relayUrl = normalizeRelayHttpUrl(relayOverride || rawNode?.relayUrl || "");
  const token = rawNode?.token?.trim() || "";
  if (!relayUrl || !token) throw new Error("PA Relay URL and Token are required");
  return { relayUrl, token, deviceId: rawNode?.deviceId || rawNode?.nodeId || "" };
}

/** 创建带完整 Relay URL 拼装的一次性配对票据 */
export async function createPairingTicketOp(
  creds: { relayUrl: string; token: string; deviceId: string },
  params?: { ttlMs?: number }
): Promise<PaPairingTicket & { relayUrl: string }> {
  const ticket = await createPairingTicketHttp({
    relayUrl: creds.relayUrl,
    token: creds.token,
    ttlMs: params?.ttlMs,
    createdByDeviceId: creds.deviceId
  });
  const fullUrl = ticket.pairUrl.startsWith("http")
    ? ticket.pairUrl
    : `${creds.relayUrl}${ticket.pairUrl.startsWith("/") ? "" : "/"}${ticket.pairUrl}`;
  return { ...ticket, pairUrl: fullUrl, relayUrl: creds.relayUrl };
}

/** 统一执行 Relay 管理员配对与设备管理 HTTP 操作 */
export async function runPairingAdminOp(
  action: "approve" | "reject" | "list" | "revoke",
  creds: { relayUrl: string; token: string },
  targetId = ""
): Promise<unknown> {
  if (action === "approve") return await approvePairingHttp({ ...creds, pairId: targetId });
  if (action === "reject") return await rejectPairingHttp({ ...creds, pairId: targetId });
  if (action === "list") return await listAuthorizedDevicesHttp(creds);
  return await revokeAuthorizedDeviceHttp({ ...creds, deviceId: targetId });
}
