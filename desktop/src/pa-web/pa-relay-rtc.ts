import type { PaNodeSummary } from "@shared/protocol";

/** 允许走 WebRTC DataChannel 直连加速的只读与幂等动作集合（审批动作强制拒走直连） */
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

const HANDSHAKE_TIMEOUT_MS = 2500;
const STUN_CONFIG: RTCConfiguration = {
  iceServers: [{ urls: "stun:stun.l.google.com:19302" }]
};

interface RtcPeerState {
  pc: RTCPeerConnection;
  dc: RTCDataChannel;
  nodeId: string;
  targetDeviceId: string;
  connGen: string;
  open: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface PaWebRtcDeps {
  sendWsSignal: (frame: Record<string, unknown>) => boolean;
  onInboundFrame: (frame: Record<string, unknown>) => void;
  onTransportChanged: () => void;
}

/**
 * 浏览器端 WebRTC DataChannel 发起器控制器：
 * - 在线且声明 `rtc_signal_v1` 能力的电脑端自动发起 STUN 直连协商；
 * - 2.5s 未握手成功或出错立即静默回退到 Cloudflare WSS 中继；
 * - 审批指令 (`resolve_approval`) 严格不走此通道。
 */
export class PaWebRtcController {
  private readonly deps: PaWebRtcDeps;
  private slot: RtcPeerState | null = null;
  private seq = 0;

  constructor(deps: PaWebRtcDeps) {
    this.deps = deps;
  }

  isDirect(nodeId?: string): boolean {
    if (!this.slot || !this.slot.open || this.slot.dc.readyState !== "open") return false;
    return nodeId ? this.slot.nodeId === nodeId : true;
  }

  canSendAction(nodeId: string, action: string): boolean {
    return this.isDirect(nodeId) && RTC_ALLOWED_ACTIONS.has(action);
  }

  sendFrame(frame: Record<string, unknown>): boolean {
    if (!this.slot || !this.slot.open || this.slot.dc.readyState !== "open") return false;
    try {
      this.slot.dc.send(JSON.stringify(frame));
      return true;
    } catch {
      // catch-ok: DataChannel 发送异常立即关闭并回退 WSS
      this.close(false);
      return false;
    }
  }

  close(sendBye: boolean): void {
    const prev = this.slot;
    if (!prev) return;
    this.slot = null;
    if (prev.timer) {
      clearTimeout(prev.timer);
    }
    if (sendBye && prev.targetDeviceId) {
      try {
        this.deps.sendWsSignal({
          type: "rtc_signal",
          connGen: prev.connGen,
          targetDeviceId: prev.targetDeviceId,
          targetNodeId: prev.nodeId,
          signalType: "bye",
          payload: null,
          expiresAt: Date.now() + 10_000
        });
      } catch {
        // catch-ok: 发送 bye 信令失败不影响本地清理
      }
    }
    try {
      prev.dc.close();
    } catch {
      // catch-ok: 关闭过期 DataChannel 时忽略已关闭异常
    }
    try {
      prev.pc.close();
    } catch {
      // catch-ok: 关闭过期 PeerConnection 时忽略已关闭异常
    }
    this.deps.onTransportChanged();
  }

  async maybeStart(
    node: PaNodeSummary | null,
    wsOpen: boolean,
    rtcEnabled: boolean
  ): Promise<void> {
    const supportsRtc =
      Boolean(node?.online) &&
      Array.isArray(node?.capabilities) &&
      node.capabilities.includes("rtc_signal_v1");
    if (
      !rtcEnabled ||
      typeof RTCPeerConnection === "undefined" ||
      !wsOpen ||
      !node ||
      !supportsRtc
    ) {
      if (this.slot && (!rtcEnabled || !node?.online || this.slot.nodeId !== node?.nodeId)) {
        this.close(false);
      }
      return;
    }
    if (this.slot && this.slot.nodeId === node.nodeId) return;

    this.close(true);
    const connGen = `rtc_${Date.now().toString(36)}_${(++this.seq).toString(36)}`;
    const targetDeviceId = node.deviceId || node.nodeId;
    const pc = new RTCPeerConnection(STUN_CONFIG);
    const dc = pc.createDataChannel("equaxis-pa-v1");
    const nextSlot: RtcPeerState = {
      pc,
      dc,
      nodeId: node.nodeId,
      targetDeviceId,
      connGen,
      open: false,
      timer: null
    };
    this.slot = nextSlot;

    nextSlot.timer = setTimeout(() => {
      if (this.slot === nextSlot && !nextSlot.open) {
        this.close(true);
      }
    }, HANDSHAKE_TIMEOUT_MS);

    dc.onopen = () => {
      if (this.slot !== nextSlot) return;
      if (nextSlot.timer) {
        clearTimeout(nextSlot.timer);
        nextSlot.timer = null;
      }
      nextSlot.open = true;
      try {
        dc.send(JSON.stringify({ type: "rtc_state", state: "open" }));
      } catch {
        // catch-ok: DC 状态包发送失败时上层回退 WSS
      }
      this.deps.onTransportChanged();
    };

    dc.onclose = () => {
      if (this.slot === nextSlot) this.close(false);
    };

    dc.onerror = () => {
      if (this.slot === nextSlot) this.close(false);
    };

    dc.onmessage = (evt) => {
      let parsed: Record<string, unknown> | null = null;
      try {
        const raw = JSON.parse(String(evt.data));
        if (raw && typeof raw === "object") parsed = raw as Record<string, unknown>;
      } catch {
        // catch-ok: 忽略非 JSON DataChannel 帧
      }
      if (parsed) this.deps.onInboundFrame(parsed);
    };

    pc.onicecandidate = (evt) => {
      if (!evt.candidate || this.slot !== nextSlot) return;
      this.deps.sendWsSignal({
        type: "rtc_signal",
        connGen,
        targetDeviceId,
        targetNodeId: node.nodeId,
        signalType: "candidate",
        payload: evt.candidate.toJSON(),
        expiresAt: Date.now() + 25_000
      });
    };

    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      if (this.slot === nextSlot) {
        this.deps.sendWsSignal({
          type: "rtc_signal",
          connGen,
          targetDeviceId,
          targetNodeId: node.nodeId,
          signalType: "offer",
          payload: offer,
          expiresAt: Date.now() + 25_000
        });
      }
    } catch {
      // catch-ok: WebRTC offer 创建失败静默回退 WSS
      if (this.slot === nextSlot) this.close(false);
    }
  }

  handleSignalError(connGen: unknown): void {
    const active = this.slot;
    if (!active) return;
    const incoming = String(connGen ?? "");
    if (!incoming || incoming === active.connGen) {
      this.close(false);
    }
  }

  handleSignal(frame: Record<string, unknown>): void {
    const active = this.slot;
    if (!active || String(frame.connGen ?? "") !== active.connGen) return;
    const signalType = String(frame.signalType ?? "");
    if (signalType === "bye") {
      this.close(false);
      return;
    }
    if (signalType === "answer" && frame.payload && typeof frame.payload === "object") {
      active.pc
        .setRemoteDescription(new RTCSessionDescription(frame.payload as RTCSessionDescriptionInit))
        .catch(() => {
          // catch-ok: 失效 SDP Answer 自动关闭槽位并回退 WSS
          if (this.slot === active) this.close(false);
        });
      return;
    }
    if (signalType === "candidate" && frame.payload && typeof frame.payload === "object") {
      active.pc
        .addIceCandidate(new RTCIceCandidate(frame.payload as RTCIceCandidateInit))
        .catch(() => {
          // catch-ok: 忽略晚到或无效 ICE Candidate
        });
    }
  }
}
