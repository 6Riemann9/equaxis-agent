import type { PaEventPayload, PaRtcSignalFrame } from "../../shared/protocol.js";
import { type NodeDownlinkContext, executeNodeDownlinkCommand } from "./node-downlink.js";

const MAX_ACTIVE_RTC_SESSIONS = 8;
const DEFAULT_SIGNAL_TTL_MS = 30_000;
const MAX_RTC_DATA_CHANNEL_BYTES = 200 * 1024;

/** WebRTC DataChannel 仅允许只读查询与经 DispatchDedupLedger 幂等校验的派单，严禁绕过 HMAC 审批链路 */
const RTC_ALLOWED_ACTIONS = new Set([
  "get_status",
  "list_sessions",
  "get_session_history",
  "get_models",
  "get_diff",
  "get_diff_file",
  "list_files",
  "read_file",
  "dispatch_status",
  "resume_session",
  "prewarm",
  "dispatch_task"
]);

interface ActiveRtcSession {
  connGen: string;
  peerDeviceId: string;
  relayEpoch?: number;
  nodeId?: string;
  open: boolean;
  createdAt: number;
  lastActivityAt: number;
}

/**
 * 桌面端可选认证 WebRTC DataChannel 协调器：
 * - 验证 rtcDirectEnabled 开关、信令时效与对端设备归属
 * - 只读查询与经幂等去重的 dispatch_task 可走直连；审批强制拒走直连保留 HMAC-WSS
 * - 设备吊销、节点断开或对端发送 bye 时立即清理关联通道
 */
export class PaRtcBridge {
  private readonly sessions = new Map<string, ActiveRtcSession>();

  private trimCapacity(): void {
    if (this.sessions.size < MAX_ACTIVE_RTC_SESSIONS) return;
    let oldestKey: string | null = null;
    let oldestAt = Number.POSITIVE_INFINITY;
    for (const [k, s] of this.sessions) {
      if (s.lastActivityAt < oldestAt) {
        oldestAt = s.lastActivityAt;
        oldestKey = k;
      }
    }
    if (oldestKey) this.sessions.delete(oldestKey);
  }

  getActiveCount(): number {
    return this.sessions.size;
  }

  isConnOpen(connGen: string): boolean {
    return this.sessions.get(connGen)?.open === true;
  }

  handleIncomingSignal(
    rawFrame: Record<string, unknown>,
    enabled: boolean,
    emitEvent: (ev: PaEventPayload) => void,
    binding?: { relayEpoch: number; nodeId: string }
  ): { accepted: boolean; reason?: string } {
    if (!enabled) {
      return { accepted: false, reason: "rtc_disabled" };
    }
    const connGen = String(rawFrame.connGen ?? "").trim();
    const peerDeviceId = String(rawFrame.fromDeviceId ?? "").trim();
    const signalType = String(rawFrame.signalType ?? "").trim() as PaRtcSignalFrame["signalType"];
    const expiresAt = Number(rawFrame.expiresAt ?? 0);

    if (!connGen || !peerDeviceId) {
      return { accepted: false, reason: "missing_identity" };
    }
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      return { accepted: false, reason: "expired" };
    }
    const existing = this.sessions.get(connGen);
    if (
      existing &&
      binding &&
      ((existing.relayEpoch !== undefined && existing.relayEpoch !== binding.relayEpoch) ||
        (existing.nodeId !== undefined && existing.nodeId !== binding.nodeId))
    ) {
      return { accepted: false, reason: "epoch_mismatch" };
    }
    if (signalType === "bye") {
      this.sessions.delete(connGen);
      emitEvent({ type: "rtc_close", connGen, peerDeviceId, reason: "peer_bye" });
      return { accepted: true };
    }
    if (signalType !== "offer" && signalType !== "answer" && signalType !== "candidate") {
      return { accepted: false, reason: "invalid_signal_type" };
    }

    if (existing) {
      if (existing.peerDeviceId !== peerDeviceId) {
        return { accepted: false, reason: "peer_mismatch" };
      }
      if (binding) {
        existing.relayEpoch = binding.relayEpoch;
        existing.nodeId = binding.nodeId;
      }
      existing.lastActivityAt = Date.now();
    } else {
      this.trimCapacity();
      const now = Date.now();
      this.sessions.set(connGen, {
        connGen,
        peerDeviceId,
        ...(binding ? { relayEpoch: binding.relayEpoch, nodeId: binding.nodeId } : {}),
        open: false,
        createdAt: now,
        lastActivityAt: now
      });
    }

    const signal: PaRtcSignalFrame = {
      type: "rtc_signal",
      connGen,
      fromDeviceId: peerDeviceId,
      targetDeviceId: String(rawFrame.targetDeviceId ?? ""),
      ...(typeof rawFrame.targetNodeId === "string" && rawFrame.targetNodeId
        ? { targetNodeId: rawFrame.targetNodeId }
        : {}),
      signalType,
      payload: rawFrame.payload ?? null,
      expiresAt
    };
    emitEvent({ type: "rtc_signal", signal });
    return { accepted: true };
  }

  sendSignal(
    params: {
      connGen: string;
      targetDeviceId: string;
      targetNodeId?: string;
      signalType: PaRtcSignalFrame["signalType"];
      payload: unknown;
      expiresAt?: number;
    },
    sendNodeFrame: (frame: Record<string, unknown>) => boolean,
    emitEvent?: (ev: PaEventPayload) => void
  ): { ok: boolean } {
    const connGen = String(params.connGen ?? "").trim();
    const targetDeviceId = String(params.targetDeviceId ?? "").trim();
    if (!connGen || !targetDeviceId) {
      return { ok: false };
    }
    if (params.signalType === "bye") {
      this.sessions.delete(connGen);
      emitEvent?.({ type: "rtc_close", connGen, peerDeviceId: targetDeviceId, reason: "local_bye" });
    }
    const expiresAt =
      typeof params.expiresAt === "number" && Number.isFinite(params.expiresAt)
        ? params.expiresAt
        : Date.now() + DEFAULT_SIGNAL_TTL_MS;

    const ok = sendNodeFrame({
      type: "rtc_signal",
      connGen,
      targetDeviceId,
      ...(params.targetNodeId ? { targetNodeId: params.targetNodeId } : {}),
      signalType: params.signalType,
      payload: params.payload ?? null,
      expiresAt
    });
    return { ok };
  }

  async handleInboundDataFrame(
    params: { connGen: string; peerDeviceId: string; frame: Record<string, unknown> },
    createDownlinkCtx: (sendFrame: (f: Record<string, unknown>) => boolean) => NodeDownlinkContext,
    emitEvent: (ev: PaEventPayload) => void,
    expected?: { relayEpoch: number; nodeId: string },
    sendWssFallback?: (f: Record<string, unknown>) => boolean
  ): Promise<{ ok: boolean; error?: string }> {
    const connGen = String(params.connGen ?? "").trim();
    const peerDeviceId = String(params.peerDeviceId ?? "").trim();
    const session = this.sessions.get(connGen);
    if (!session || session.peerDeviceId !== peerDeviceId) {
      return { ok: false, error: "Unauthorized or unknown RTC session" };
    }
    if (
      expected &&
      ((session.relayEpoch !== undefined && session.relayEpoch !== expected.relayEpoch) ||
        (session.nodeId !== undefined && session.nodeId !== expected.nodeId))
    ) {
      return { ok: false, error: "Stale RTC session identity mismatch" };
    }
    session.lastActivityAt = Date.now();

    const frame = params.frame;
    if (!frame || typeof frame !== "object") {
      return { ok: false, error: "Invalid RTC frame" };
    }

    const type = String(frame.type ?? "");
    if (type === "rtc_state") {
      const state = String(frame.state ?? "");
      session.open = state === "open";
      if (state === "closed") {
        this.sessions.delete(connGen);
      }
      return { ok: true };
    }

    const sendDirect = (outFrame: Record<string, unknown>): boolean => {
      // 异步下行命令执行期间若 RTC 会话已关闭/重建或所属 Relay 世代已变更，严禁回发旧帧
      const current = this.sessions.get(connGen);
      if (current !== session || session.peerDeviceId !== peerDeviceId) {
        return false;
      }
      if (
        expected &&
        ((session.relayEpoch !== undefined && session.relayEpoch !== expected.relayEpoch) ||
          (session.nodeId !== undefined && session.nodeId !== expected.nodeId))
      ) {
        return false;
      }
      const serializedBytes = Buffer.byteLength(JSON.stringify(outFrame), "utf8");
      if (serializedBytes > MAX_RTC_DATA_CHANNEL_BYTES) {
        return sendWssFallback ? sendWssFallback(outFrame) : false;
      }
      emitEvent({
        type: "rtc_outbound_frame",
        connGen,
        peerDeviceId,
        frame: outFrame
      });
      return true;
    };

    if (type === "ping") {
      sendDirect({ type: "pong", ts: frame.ts ?? Date.now() });
      return { ok: true };
    }

    if (type !== "client_cmd") {
      return { ok: false, error: `Unsupported RTC frame type: ${type}` };
    }

    const action = String(frame.action ?? "").trim();
    if (action === "resolve_approval" || action === "approve_action") {
      return { ok: false, error: "Approvals must use HMAC-signed WSS channel" };
    }
    if (!RTC_ALLOWED_ACTIONS.has(action)) {
      return { ok: false, error: `Unsupported action over RTC direct channel: ${action}` };
    }

    const ctx = createDownlinkCtx(sendDirect);
    await executeNodeDownlinkCommand(ctx, {
      type: "cmd_dispatch",
      cmdId: String(frame.cmdId ?? ""),
      action,
      payload:
        frame.payload && typeof frame.payload === "object"
          ? (frame.payload as Record<string, unknown>)
          : {},
      requestClientId: peerDeviceId
    });
    return { ok: true };
  }

  broadcastStreamFrame(
    frame: Record<string, unknown>,
    emitEvent: (ev: PaEventPayload) => void,
    expected?: { relayEpoch?: number; nodeId?: string }
  ): void {
    if (this.sessions.size === 0) return;
    if (frame.type !== "node_events") return;
    if (Buffer.byteLength(JSON.stringify(frame), "utf8") > MAX_RTC_DATA_CHANNEL_BYTES) {
      return;
    }
    for (const session of this.sessions.values()) {
      if (!session.open) continue;
      if (expected?.relayEpoch !== undefined && session.relayEpoch !== undefined && session.relayEpoch !== expected.relayEpoch) {
        continue;
      }
      if (expected?.nodeId !== undefined && session.nodeId !== undefined && session.nodeId !== expected.nodeId) {
        continue;
      }
      emitEvent({
        type: "rtc_outbound_frame",
        connGen: session.connGen,
        peerDeviceId: session.peerDeviceId,
        frame
      });
    }
  }

  closePeer(peerDeviceId: string, reason: string, emitEvent: (ev: PaEventPayload) => void): void {
    const target = String(peerDeviceId ?? "").trim();
    if (!target) return;
    for (const [connGen, session] of [...this.sessions]) {
      if (session.peerDeviceId === target) {
        this.sessions.delete(connGen);
        emitEvent({ type: "rtc_close", connGen, peerDeviceId: target, reason });
      }
    }
  }

  closeAll(reason: string, emitEvent: (ev: PaEventPayload) => void): void {
    for (const [connGen, session] of [...this.sessions]) {
      this.sessions.delete(connGen);
      emitEvent({ type: "rtc_close", connGen, peerDeviceId: session.peerDeviceId, reason });
    }
  }
}
