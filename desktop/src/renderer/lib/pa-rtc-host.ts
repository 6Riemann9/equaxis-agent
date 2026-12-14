import type { PaEventPayload, PaRtcSignalFrame } from "@shared/protocol";
import { getDesktopClient } from "./client";

const STUN_CONFIG: RTCConfiguration = {
  iceServers: [{ urls: "stun:stun.l.google.com:19302" }]
};

interface PeerSlot {
  connGen: string;
  peerDeviceId: string;
  pc: RTCPeerConnection;
  dc: RTCDataChannel | null;
  pendingCandidates: RTCIceCandidateInit[];
}

const activePeers = new Map<string, PeerSlot>();

function closePeerSlot(connGen: string): void {
  const slot = activePeers.get(connGen);
  if (!slot) return;
  activePeers.delete(connGen);
  try {
    slot.dc?.close();
  } catch {
    // catch-ok: 关闭过期 DataChannel 忽略已关闭状态
  }
  try {
    slot.pc.close();
  } catch {
    // catch-ok: 关闭过期 PeerConnection 忽略已关闭状态
  }
}

function wireDataChannel(slot: PeerSlot, dc: RTCDataChannel): void {
  slot.dc = dc;
  const client = getDesktopClient();

  dc.onopen = () => {
    void client
      .paRtcInboundFrame({
        connGen: slot.connGen,
        peerDeviceId: slot.peerDeviceId,
        frame: { type: "rtc_state", state: "open" }
      })
      .catch(() => {
        // catch-ok: 主进程关闭期间通知 open 失败可忽略
      });
  };

  dc.onclose = () => {
    void client
      .paRtcInboundFrame({
        connGen: slot.connGen,
        peerDeviceId: slot.peerDeviceId,
        frame: { type: "rtc_state", state: "closed" }
      })
      .catch(() => {
        // catch-ok: 主进程关闭期间通知 closed 失败可忽略
      });
    closePeerSlot(slot.connGen);
  };

  dc.onmessage = (evt) => {
    let parsed: Record<string, unknown> | null = null;
    try {
      const raw = JSON.parse(String(evt.data));
      if (raw && typeof raw === "object") parsed = raw as Record<string, unknown>;
    } catch {
      // catch-ok: 忽略非 JSON DataChannel 帧
    }
    if (!parsed) return;
    void client
      .paRtcInboundFrame({
        connGen: slot.connGen,
        peerDeviceId: slot.peerDeviceId,
        frame: parsed
      })
      .catch(() => {
        // catch-ok: 转发入站 RTC 指令异常由上层重连兜底
      });
  };
}

function getOrCreatePeerSlot(connGen: string, peerDeviceId: string): PeerSlot {
  const existing = activePeers.get(connGen);
  if (existing) return existing;

  const pc = new RTCPeerConnection(STUN_CONFIG);
  const slot: PeerSlot = {
    connGen,
    peerDeviceId,
    pc,
    dc: null,
    pendingCandidates: []
  };
  activePeers.set(connGen, slot);

  pc.onicecandidate = (ev) => {
    if (!ev.candidate) return;
    const client = getDesktopClient();
    void client
      .paRtcSendSignal({
        connGen,
        targetDeviceId: peerDeviceId,
        signalType: "candidate",
        payload: ev.candidate.toJSON()
      })
      .catch(() => {
        // catch-ok: 候选发送失败自动回退 WSS
      });
  };

  pc.ondatachannel = (ev) => {
    wireDataChannel(slot, ev.channel);
  };

  pc.onconnectionstatechange = () => {
    if (pc.connectionState === "failed" || pc.connectionState === "closed") {
      closePeerSlot(connGen);
    }
  };

  return slot;
}

async function handleRtcSignal(signal: PaRtcSignalFrame): Promise<void> {
  if (typeof RTCPeerConnection === "undefined") return;
  const connGen = signal.connGen;
  const peerDeviceId = signal.fromDeviceId || signal.targetDeviceId;
  if (!connGen || !peerDeviceId) return;

  if (signal.signalType === "bye") {
    closePeerSlot(connGen);
    return;
  }

  const slot = getOrCreatePeerSlot(connGen, peerDeviceId);
  if (signal.signalType === "offer" && signal.payload && typeof signal.payload === "object") {
    await slot.pc.setRemoteDescription(new RTCSessionDescription(signal.payload as RTCSessionDescriptionInit));
    for (const cand of slot.pendingCandidates) {
      await slot.pc.addIceCandidate(new RTCIceCandidate(cand)).catch(() => {
        // catch-ok: 单个失效 ICE candidate 不阻断其余候选
      });
    }
    slot.pendingCandidates.length = 0;
    const answer = await slot.pc.createAnswer();
    await slot.pc.setLocalDescription(answer);
    await getDesktopClient().paRtcSendSignal({
      connGen,
      targetDeviceId: peerDeviceId,
      signalType: "answer",
      payload: answer
    });
    return;
  }

  if (signal.signalType === "candidate" && signal.payload && typeof signal.payload === "object") {
    const init = signal.payload as RTCIceCandidateInit;
    if (slot.pc.remoteDescription) {
      await slot.pc.addIceCandidate(new RTCIceCandidate(init)).catch(() => {
        // catch-ok: 忽略晚到或不支持的 ICE candidate
      });
    } else {
      slot.pendingCandidates.push(init);
    }
  }
}

/** 供 pa-slice 动态加载的 WebRTC 宿主事件分发入口 */
export function handlePaRtcHostEvent(
  event: Extract<PaEventPayload, { type: "rtc_signal" | "rtc_outbound_frame" | "rtc_close" }>
): void {
  if (event.type === "rtc_signal") {
    void handleRtcSignal(event.signal).catch(() => {
      // catch-ok: 信令失败时对端会在 2.5s 内自动回退 WSS
      closePeerSlot(event.signal.connGen);
    });
    return;
  }

  if (event.type === "rtc_outbound_frame") {
    const slot = activePeers.get(event.connGen);
    if (slot?.dc && slot.dc.readyState === "open") {
      try {
        slot.dc.send(JSON.stringify(event.frame));
      } catch {
        // catch-ok: DataChannel 发送异常关闭槽位回退 WSS
        closePeerSlot(event.connGen);
      }
    }
    return;
  }

  if (event.type === "rtc_close") {
    if (event.connGen) {
      closePeerSlot(event.connGen);
    } else if (event.peerDeviceId) {
      for (const [k, s] of [...activePeers]) {
        if (s.peerDeviceId === event.peerDeviceId) closePeerSlot(k);
      }
    } else {
      for (const k of [...activePeers.keys()]) closePeerSlot(k);
    }
  }
}
