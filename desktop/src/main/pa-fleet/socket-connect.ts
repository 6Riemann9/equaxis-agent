import os from "node:os";
import type { WebSocket } from "ws";
import type {
  PaAuthorizedDevice,
  PaDispatchAckEvent,
  PaEventPayload,
  PaNodeProject,
  PaNodeSummary,
  PaOfflineQueueItem,
  PaPendingPairRequest,
  PaStateSnapshot,
  PaStreamEvent,
  PaTurnBoundEvent
} from "../../shared/protocol.js";
import { sanitizeErrorText } from "./config-helpers.js";
import {
  CONNECT_WAIT_TIMEOUT_MS,
  PING_INTERVAL_MS,
  type PaRawNodeConfig,
  type PaRelayConfigModule,
  type PaRelayProtocolModule,
  normalizeWsMessageData
} from "./shared.js";

/** 绑定当前 Node Uplink 连接与不可变身份的冻结快照 */
export interface NodeSocketTarget {
  readonly ws: WebSocket;
  readonly epoch: number;
  readonly nodeId: string;
  readonly relayUrl: string;
  readonly token: string;
  readonly approvalSecret: string;
}

/**
 * Node Uplink WebSocket 建立与事件绑定所需宿主接口。
 */
export interface NodeSocketHost {
  hubVersion: string;
  snapshotIntervalMs: number;
  isDisposed(): boolean;
  isStopped(): boolean;
  getEpoch(): number;
  getWs(): WebSocket | null;
  setWs(ws: WebSocket | null): void;
  createWebSocket(url: string): WebSocket;
  setConnectingFailure(msg: string): void;
  scheduleReconnect(): void;
  onOpenState(): void;
  collectLocalProjects(
    configMod: PaRelayConfigModule,
    extraProjects?: unknown[]
  ): Promise<PaNodeProject[]>;
  setCachedProjectsCount(count: number): void;
  isConnected(): boolean;
  sendNodeFrame(frame: Record<string, unknown>, target?: NodeSocketTarget): boolean;
  pushSnapshotNow(force?: boolean, target?: NodeSocketTarget): Promise<void>;
  emitStateChanged(): Promise<PaStateSnapshot>;
  setLastError(msg: string): void;
  setConnecting(connecting: boolean): void;
  setTimers(
    snapshotTimer: ReturnType<typeof setInterval>,
    pingTimer: ReturnType<typeof setInterval>
  ): void;
  handleDownlinkCommand(
    frame: Record<string, unknown>,
    target?: NodeSocketTarget
  ): Promise<void>;
  emitEvent(payload: PaEventPayload): void;
  handleIncomingRtcSignal(frame: Record<string, unknown>, target: NodeSocketTarget): void;
  onPersonalSyncOpen?(target: NodeSocketTarget): void;
  handlePersonalSyncFrame?(frame: Record<string, unknown>, target: NodeSocketTarget): boolean;
  onClose(info: { code?: number; settled: boolean; closeError: string }): void;
}

/**
 * Fleet Client WebSocket 建立与事件绑定所需宿主接口。
 */
export interface ClientSocketHost {
  isDisposed(): boolean;
  isStopped(): boolean;
  getEpoch(): number;
  getWs(): WebSocket | null;
  setWs(ws: WebSocket | null): void;
  createWebSocket(url: string): WebSocket;
  setConnectingFailure(msg: string): void;
  scheduleReconnect(): void;
  onOpen(relayUrl: string): void;
  sendClientFrame(frame: Record<string, unknown>): boolean;
  setPingTimer(pingTimer: ReturnType<typeof setInterval>): void;
  onFleetStateFrame(data: {
    nodes: PaNodeSummary[];
    offlineQueue: PaOfflineQueueItem[];
    relayCapabilities?: string[];
    pendingPairs: PaPendingPairRequest[];
    devices: PaAuthorizedDevice[];
  }): void;
  emitEvent(payload: PaEventPayload): void;
  onCmdResult(frame: Record<string, unknown>): void;
  setLastError(msg: string): void;
  setConnecting(connecting: boolean): void;
  onClose(info: { code?: number; settled: boolean; closeError: string }): void;
}

function safeCloseStaleWs(ws: WebSocket, reason: string): void {
  try {
    ws.close(1000, reason);
  } catch {
    // catch-ok: stale socket close before handshake
  }
}

function extractWsErrorMessage(
  evt: unknown,
  secrets: string | ReadonlyArray<string | null | undefined>,
  fallback: string
): string {
  const errEvt = evt as { message?: string; error?: unknown } | undefined;
  const raw =
    errEvt?.message ||
    (errEvt?.error !== undefined ? sanitizeErrorText(errEvt.error, secrets) : fallback);
  return sanitizeErrorText(raw, secrets);
}

/**
 * 打开 Node Uplink WebSocket 并绑定生命周期与世代守卫。
 */
export function openNodeSocketOp(
  host: NodeSocketHost,
  params: {
    wsUrl: string;
    config: PaRawNodeConfig;
    configMod: PaRelayConfigModule;
    protocolMod: PaRelayProtocolModule;
    epoch: number;
  }
): Promise<void> {
  const { wsUrl, config, configMod, protocolMod, epoch } = params;
  return new Promise((resolve, reject) => {
    let settled = false;
    const settleOk = () => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      resolve();
    };
    const settleErr = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      reject(err);
    };

    const isCurrentEpoch = (): boolean =>
      !host.isDisposed() && !host.isStopped() && epoch === host.getEpoch();

    let ws: WebSocket;
    const isCurrentSocket = (): boolean => isCurrentEpoch() && host.getWs() === ws;

    const connectTimer = setTimeout(() => {
      if (!isCurrentSocket()) {
        settleOk();
        return;
      }
      const timeoutErr = new Error("Node Uplink WebSocket connection timed out");
      host.setConnectingFailure(timeoutErr.message);
      settleErr(timeoutErr);
    }, CONNECT_WAIT_TIMEOUT_MS);
    connectTimer.unref?.();

    try {
      ws = host.createWebSocket(wsUrl);
    } catch (err) {
      if (!isCurrentEpoch()) {
        settleOk();
        return;
      }
      const error = new Error(sanitizeErrorText(err, [config.token, config.approvalSecret]));
      host.setConnectingFailure(error.message);
      host.scheduleReconnect();
      settleErr(error);
      return;
    }

    if (!isCurrentEpoch()) {
      safeCloseStaleWs(ws, "Stale node uplink");
      settleOk();
      return;
    }
    host.setWs(ws);
    const target: NodeSocketTarget = Object.freeze({
      ws,
      epoch,
      nodeId: config.nodeId,
      relayUrl: config.relayUrl,
      token: config.token,
      approvalSecret: config.approvalSecret || ""
    });

    ws.addEventListener("open", () => {
      if (!isCurrentSocket()) return;
      host.onOpenState();

      void host
        .collectLocalProjects(configMod, config.projects)
        .then((projects) => {
          if (!isCurrentSocket()) return;
          host.setCachedProjectsCount(projects.length);
          if (!host.isConnected()) return;
          host.sendNodeFrame(
            protocolMod.normalizeNodeHello({
              nodeId: config.nodeId,
              deviceId: config.deviceId || config.nodeId,
              capabilities: [
                ...(protocolMod.PA_NODE_CAPABILITIES ? [...protocolMod.PA_NODE_CAPABILITIES] : []),
                "pa_personal_sync_v1"
              ],
              name: config.nodeName,
              platform: process.platform,
              arch: process.arch,
              hostname: os.hostname(),
              hubVersion: host.hubVersion,
              projects
            }),
            target
          );
          return host.pushSnapshotNow(true, target);
        })
        .then(() => {
          if (!isCurrentSocket()) {
            settleOk();
            return;
          }
          host.onPersonalSyncOpen?.(target);
          void host.emitStateChanged();
          settleOk();
        })
        .catch((err) => {
          if (!isCurrentSocket()) {
            settleOk();
            return;
          }
          host.setLastError(sanitizeErrorText(err, [config.token, config.approvalSecret]));
          settleOk();
        });

      const snapshotTimer = setInterval(() => {
        if (isCurrentSocket()) void host.pushSnapshotNow(false, target);
      }, host.snapshotIntervalMs);
      snapshotTimer.unref?.();

      const nodePingTimer = setInterval(() => {
        if (isCurrentSocket()) host.sendNodeFrame({ type: "ping", ts: Date.now() }, target);
      }, PING_INTERVAL_MS);
      nodePingTimer.unref?.();

      host.setTimers(snapshotTimer, nodePingTimer);
    });

    ws.addEventListener("message", (evt) => {
      if (!isCurrentSocket()) return;
      const frame = protocolMod.safeParseJsonFrame(normalizeWsMessageData(evt.data));
      if (!frame) return;
      if (frame.type === "cmd_dispatch") {
        void host.handleDownlinkCommand(frame, target);
      } else if (frame.type === "pair_pending" && frame.request && typeof frame.request === "object") {
        host.emitEvent({ type: "pair_pending", request: frame.request as PaPendingPairRequest });
      } else if (frame.type === "rtc_signal") {
        host.handleIncomingRtcSignal(frame, target);
      } else if (host.handlePersonalSyncFrame?.(frame, target)) {
        // handled by primary personal E2E sync controller
      } else if (frame.type === "ping") {
        host.sendNodeFrame({ type: "pong", ts: frame.ts ?? Date.now() }, target);
      }
    });

    ws.addEventListener("error", (evt) => {
      if (!isCurrentSocket()) {
        settleOk();
        return;
      }
      const errMsg = extractWsErrorMessage(
        evt,
        [config.token, config.approvalSecret],
        "Node Uplink WebSocket error"
      );
      host.setLastError(errMsg);
      if (!settled) {
        host.setConnecting(false);
        settleErr(new Error(errMsg));
      }
    });

    ws.addEventListener("close", (evt) => {
      const wasCurrentWs = host.getWs() === ws;
      if (wasCurrentWs) {
        host.setWs(null);
      }
      if (host.isDisposed() || host.isStopped() || epoch !== host.getEpoch() || !wasCurrentWs) {
        settleOk();
        return;
      }
      const closeEvt = evt as { reason?: string; code?: number } | undefined;
      const reason = closeEvt?.reason || `code ${closeEvt?.code ?? 1006}`;
      const closeError = sanitizeErrorText(`Node Uplink closed (${reason})`, [
        config.token,
        config.approvalSecret
      ]);
      host.onClose({
        code: closeEvt?.code,
        settled,
        closeError
      });
      if (!settled) {
        settleErr(new Error(closeError));
      }
    });
  });
}

/**
 * 打开 Fleet Client WebSocket 并绑定生命周期与世代守卫。
 */
export function openClientSocketOp(
  host: ClientSocketHost,
  params: {
    wsUrl: string;
    relayUrl: string;
    token: string;
    protocolMod: PaRelayProtocolModule;
    epoch: number;
  }
): Promise<void> {
  const { wsUrl, relayUrl, token, protocolMod, epoch } = params;
  return new Promise((resolve, reject) => {
    let settled = false;
    let opened = false;
    let postOpenGrace: ReturnType<typeof setTimeout> | null = null;
    const settleOk = () => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      if (postOpenGrace) clearTimeout(postOpenGrace);
      resolve();
    };
    const settleErr = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      if (postOpenGrace) clearTimeout(postOpenGrace);
      reject(err);
    };

    const isCurrentEpoch = (): boolean =>
      !host.isDisposed() && !host.isStopped() && epoch === host.getEpoch();

    let ws: WebSocket;
    const isCurrentSocket = (): boolean => isCurrentEpoch() && host.getWs() === ws;

    const connectTimer = setTimeout(() => {
      if (!isCurrentSocket()) {
        settleOk();
        return;
      }
      const timeoutErr = new Error("PA Fleet Client WebSocket connection timed out");
      host.setConnectingFailure(timeoutErr.message);
      settleErr(timeoutErr);
    }, CONNECT_WAIT_TIMEOUT_MS);
    connectTimer.unref?.();

    try {
      ws = host.createWebSocket(wsUrl);
    } catch (err) {
      if (!isCurrentEpoch()) {
        settleOk();
        return;
      }
      const error = new Error(sanitizeErrorText(err, [token]));
      host.setConnectingFailure(error.message);
      host.scheduleReconnect();
      settleErr(error);
      return;
    }

    if (!isCurrentEpoch()) {
      safeCloseStaleWs(ws, "Stale fleet client");
      settleOk();
      return;
    }
    host.setWs(ws);

    ws.addEventListener("open", () => {
      if (!isCurrentSocket()) return;
      opened = true;
      host.onOpen(relayUrl);
      const clientPingTimer = setInterval(() => {
        if (isCurrentSocket()) host.sendClientFrame({ type: "ping", ts: Date.now() });
      }, PING_INTERVAL_MS);
      clientPingTimer.unref?.();
      host.setPingTimer(clientPingTimer);
      postOpenGrace = setTimeout(() => {
        settleOk();
      }, 150);
      postOpenGrace.unref?.();
    });

    ws.addEventListener("message", (evt) => {
      if (!isCurrentSocket()) return;
      const frame = protocolMod.safeParseJsonFrame(normalizeWsMessageData(evt.data));
      if (!frame) return;
      if (frame.type === "fleet_state") {
        host.onFleetStateFrame({
          nodes: Array.isArray(frame.nodes) ? (frame.nodes as PaNodeSummary[]) : [],
          offlineQueue: Array.isArray(frame.offlineQueue)
            ? (frame.offlineQueue as PaOfflineQueueItem[])
            : [],
          ...(Array.isArray(frame.relayCapabilities)
            ? { relayCapabilities: frame.relayCapabilities.map((item) => String(item)) }
            : {}),
          pendingPairs: Array.isArray(frame.pendingPairs)
            ? (frame.pendingPairs as PaPendingPairRequest[])
            : [],
          devices: Array.isArray(frame.devices) ? (frame.devices as PaAuthorizedDevice[]) : []
        });
        if (opened) settleOk();
        return;
      }
      if (frame.type === "dispatch_ack") {
        host.emitEvent({ type: "dispatch_ack", ack: frame as unknown as PaDispatchAckEvent });
        return;
      }
      if (frame.type === "turn_bound") {
        host.emitEvent({ type: "turn_bound", bound: frame as unknown as PaTurnBoundEvent });
        return;
      }
      if (frame.type === "pair_pending" && frame.request && typeof frame.request === "object") {
        host.emitEvent({ type: "pair_pending", request: frame.request as PaPendingPairRequest });
        return;
      }
      if (frame.type === "node_events") {
        const nodeId = String(frame.nodeId ?? "");
        const events = Array.isArray(frame.events) ? (frame.events as PaStreamEvent[]) : [];
        host.emitEvent({ type: "node_events", nodeId, events });
        return;
      }
      if (frame.type === "cmd_result") {
        host.onCmdResult(frame);
      }
    });

    ws.addEventListener("error", (evt) => {
      if (!isCurrentSocket()) {
        settleOk();
        return;
      }
      const errMsg = extractWsErrorMessage(evt, [token], "PA Fleet Client WebSocket error");
      host.setLastError(errMsg);
      if (!settled) {
        host.setConnecting(false);
        settleErr(new Error(errMsg));
      }
    });

    ws.addEventListener("close", (evt) => {
      const wasCurrentWs = host.getWs() === ws;
      if (wasCurrentWs) {
        host.setWs(null);
      }
      if (host.isDisposed() || host.isStopped() || epoch !== host.getEpoch() || !wasCurrentWs) {
        settleOk();
        return;
      }
      const closeEvt = evt as { reason?: string; code?: number } | undefined;
      const reason = closeEvt?.reason || `code ${closeEvt?.code ?? 1006}`;
      const closeError = sanitizeErrorText(`PA Fleet client closed (${reason})`, [token]);
      host.onClose({
        code: closeEvt?.code,
        settled,
        closeError
      });
      if (!settled) {
        settleErr(new Error(closeError));
      }
    });
  });
}
