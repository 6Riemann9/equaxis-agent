import type { PaEventPayload } from "@shared/protocol";
import { getDesktopClient } from "../../lib/client";
import { sanitizeUserFacingError } from "../../lib/sanitize-notice";
import type { PaRuntimeContext } from "./pa-remote-runtime";
import type { DesktopSliceCreator, PaSlice } from "./types";

type PaRemoteRuntimeModule = typeof import("./pa-remote-runtime");

/** 创建极轻量级 PA Slice：首屏仅常驻初始态与 paRefreshState，远控与外部会话同步均按需动态加载 */
export const createPaSlice: DesktopSliceCreator<PaSlice> = (set, get) => {
  const rtCtx: PaRuntimeContext = {
    set: (partial) => set(partial),
    get: () => get()
  };
  let cachedRuntime: PaRemoteRuntimeModule | null = null;
  let runtimePromise: Promise<PaRemoteRuntimeModule> | null = null;
  let eventQueueTail: Promise<void> = Promise.resolve();
  let rtcQueueTail: Promise<void> = Promise.resolve();

  const loadRemoteRuntime = (): Promise<PaRemoteRuntimeModule> => {
    if (cachedRuntime) return Promise.resolve(cachedRuntime);
    if (!runtimePromise) {
      runtimePromise = import("./pa-remote-runtime")
        .then((mod) => {
          cachedRuntime = mod;
          return mod;
        })
        .catch((err) => {
          runtimePromise = null;
          throw err;
        });
    }
    return runtimePromise;
  };

  const enqueueRuntimeEvent = (task: (rt: PaRemoteRuntimeModule) => void) => {
    eventQueueTail = eventQueueTail
      .then(() => loadRemoteRuntime())
      .then((rt) => task(rt))
      .catch((err) => {
        set({ paError: sanitizeUserFacingError(err) });
      });
  };

  return {
    paState: null,
    paLoading: false,
    paSaving: false,
    paError: null,
    paActiveNodeId: "local",
    paSelectedProjectByNode: {},
    paSessionsByNode: {},
    paActiveSessionByNode: {},
    paThreadsByKey: {},
    paModelsByNode: {},
    paSelectedModelByNode: {},
    paPermissionModeByNode: {},
    paThinkingLevelByNode: {},
    paLiveApprovalsByNode: {},
    paResolvingApprovalIds: {},
    paRecentlyResolvedApprovals: {},
    paDiffOpen: false,
    paDiffByKey: {},
    paFilesOpen: false,
    paFilesByKey: {},
    paDraftByKey: {},
    paActivePairTicket: null,
    paPendingClaim: null,
    paAuthorizedDevices: [],
    paPendingPairs: [],
    paDispatchStageByKey: {},

    paClearError: () => set({ paError: null }),
    paClearPendingClaim: () => set({ paPendingClaim: null }),

    paCreatePairTicket: async (opts) => (await loadRemoteRuntime()).paCreatePairTicket(rtCtx, opts),
    paClaimPairCode: async (input) => (await loadRemoteRuntime()).paClaimPairCode(rtCtx, input),
    paApprovePair: async (pairId) => (await loadRemoteRuntime()).paApprovePair(rtCtx, pairId),
    paRejectPair: async (pairId) => (await loadRemoteRuntime()).paRejectPair(rtCtx, pairId),
    paRefreshDevices: async () => (await loadRemoteRuntime()).paRefreshDevices(rtCtx),
    paRevokeDevice: async (deviceId) => (await loadRemoteRuntime()).paRevokeDevice(rtCtx, deviceId),

    paRefreshState: async () => {
      const api = getDesktopClient();
      if (typeof api.paGetState !== "function") return null;
      set({ paLoading: true });
      try {
        const snapshot = await api.paGetState();
        set({ paState: snapshot, paLoading: false, paError: null });
        return snapshot;
      } catch (err) {
        set({ paLoading: false, paError: sanitizeUserFacingError(err) });
        return null;
      }
    },

    paUpdateConfig: async (patch) => (await loadRemoteRuntime()).paUpdateConfig(rtCtx, patch),
    paToggleNodeUplink: async (enable) =>
      (await loadRemoteRuntime()).paToggleNodeUplink(rtCtx, enable),
    paToggleFleetClient: async (enable) =>
      (await loadRemoteRuntime()).paToggleFleetClient(rtCtx, enable),
    paSelectNode: async (nodeId) => (await loadRemoteRuntime()).paSelectNode(rtCtx, nodeId),
    paSelectRemoteProject: async (nodeId, cwd) =>
      (await loadRemoteRuntime()).paSelectRemoteProject(rtCtx, nodeId, cwd),
    paLoadRemoteSessions: async (nodeId, opts) =>
      (await loadRemoteRuntime()).paLoadRemoteSessions(rtCtx, nodeId, opts),
    paLoadRemoteModels: async (nodeId, cwd) =>
      (await loadRemoteRuntime()).paLoadRemoteModels(rtCtx, nodeId, cwd),
    paSelectRemoteSession: async (nodeId, session) =>
      (await loadRemoteRuntime()).paSelectRemoteSession(rtCtx, nodeId, session),

    paStartNewRemoteSession: (nodeId, cwd) => {
      set((state) => {
        const nextCwd = cwd ?? state.paSelectedProjectByNode[nodeId] ?? "";
        return {
          paActiveSessionByNode: { ...state.paActiveSessionByNode, [nodeId]: null },
          ...(nextCwd
            ? {
                paSelectedProjectByNode: {
                  ...state.paSelectedProjectByNode,
                  [nodeId]: nextCwd
                }
              }
            : {})
        };
      });
    },

    paLoadRemoteHistory: async (nodeId, params) =>
      (await loadRemoteRuntime()).paLoadRemoteHistory(rtCtx, nodeId, params),
    paDispatchRemotePrompt: async (params) =>
      (await loadRemoteRuntime()).paDispatchRemotePrompt(rtCtx, params),
    paAbortRemoteSession: async (nodeId, sessionId) =>
      (await loadRemoteRuntime()).paAbortRemoteSession(rtCtx, nodeId, sessionId),
    paSetRemoteControl: async (input) =>
      (await loadRemoteRuntime()).paSetRemoteControl(rtCtx, input),

    paSetRemoteDraftModel: (nodeId, model) =>
      set((state) => ({
        paSelectedModelByNode: { ...state.paSelectedModelByNode, [nodeId]: model }
      })),
    paSetRemoteDraftPermissionMode: (nodeId, mode) =>
      set((state) => ({
        paPermissionModeByNode: { ...state.paPermissionModeByNode, [nodeId]: mode }
      })),
    paSetRemoteDraftThinkingLevel: (nodeId, level) =>
      set((state) => ({
        paThinkingLevelByNode: { ...state.paThinkingLevelByNode, [nodeId]: level }
      })),
    paSetRemoteDraftText: (key, text) =>
      set((state) => ({
        paDraftByKey: { ...state.paDraftByKey, [key]: text }
      })),

    paResolveRemoteApproval: async (input) =>
      (await loadRemoteRuntime()).paResolveRemoteApproval(rtCtx, input),
    paSetDiffOpen: (open) =>
      set(() => ({
        paDiffOpen: open,
        ...(open ? { paFilesOpen: false } : {})
      })),
    paLoadRemoteDiff: async (nodeId, cwd) =>
      (await loadRemoteRuntime()).paLoadRemoteDiff(rtCtx, nodeId, cwd),
    paLoadRemoteDiffFile: async (nodeId, cwd, filePath, staged) =>
      (await loadRemoteRuntime()).paLoadRemoteDiffFile(rtCtx, nodeId, cwd, filePath, staged),
    paSetFilesOpen: (open) =>
      set(() => ({
        paFilesOpen: open,
        ...(open ? { paDiffOpen: false } : {})
      })),
    paLoadRemoteFiles: async (nodeId, cwd, dirPath) =>
      (await loadRemoteRuntime()).paLoadRemoteFiles(rtCtx, nodeId, cwd, dirPath),
    paOpenRemoteFile: async (nodeId, filePath, opts) =>
      (await loadRemoteRuntime()).paOpenRemoteFile(rtCtx, nodeId, filePath, opts),
    paOfflineAction: async (id, action) =>
      (await loadRemoteRuntime()).paOfflineAction(rtCtx, id, action),

    paHandleEvent: (event: PaEventPayload) => {
      if (!event || typeof event !== "object") return;
      if (event.type === "state_changed") {
        set((state) => ({
          paState: event.state,
          ...(event.state.config.configured && state.paPendingClaim ? { paPendingClaim: null } : {})
        }));
        return;
      }
      if (event.type === "pair_pending") {
        set((state) => {
          const exists = state.paPendingPairs.some((p) => p.pairId === event.request.pairId);
          const next = exists
            ? state.paPendingPairs.map((p) => (p.pairId === event.request.pairId ? event.request : p))
            : [...state.paPendingPairs, event.request];
          return { paPendingPairs: next };
        });
        return;
      }
      if (event.type === "dispatch_ack") {
        if (cachedRuntime) {
          cachedRuntime.handleDispatchAckEvent(rtCtx, event.ack);
        } else {
          enqueueRuntimeEvent((rt) => rt.handleDispatchAckEvent(rtCtx, event.ack));
        }
        return;
      }
      if (event.type === "turn_bound") {
        if (cachedRuntime) {
          cachedRuntime.handleTurnBoundEvent(rtCtx, event.bound);
        } else {
          enqueueRuntimeEvent((rt) => rt.handleTurnBoundEvent(rtCtx, event.bound));
        }
        return;
      }
      if (event.type === "local_sessions_changed") {
        if (cachedRuntime) {
          cachedRuntime.scheduleLocalSessionsRefresh(rtCtx, event.sessionId, event.reason);
        } else {
          enqueueRuntimeEvent((rt) =>
            rt.scheduleLocalSessionsRefresh(rtCtx, event.sessionId, event.reason)
          );
        }
        return;
      }
      if (event.type === "fleet_state") {
        set((state) => ({
          paState: state.paState
            ? {
                ...state.paState,
                fleet: event.fleet,
                localStatus: event.localStatus
              }
            : state.paState
        }));
        const cur = get();
        const localNodeId = cur.paState?.config.nodeId ?? "";
        const hasRemoteNodes =
          event.fleet.nodes.length > 1 ||
          event.fleet.nodes.some((n) => Boolean(localNodeId && n.nodeId !== localNodeId));
        const needsRuntime = Boolean(
          cachedRuntime ||
            cur.paActiveNodeId !== "local" ||
            hasRemoteNodes ||
            Object.keys(cur.paLiveApprovalsByNode).length > 0 ||
            Object.keys(cur.paThreadsByKey).length > 0
        );
        if (!needsRuntime) return;
        if (cachedRuntime) {
          cachedRuntime.handleFleetStateEvent(rtCtx, event);
        } else {
          enqueueRuntimeEvent((rt) => rt.handleFleetStateEvent(rtCtx, event));
        }
        return;
      }
      if (
        event.type === "rtc_signal" ||
        event.type === "rtc_outbound_frame" ||
        event.type === "rtc_close"
      ) {
        rtcQueueTail = rtcQueueTail
          .then(() => import("../../lib/pa-rtc-host"))
          .then((mod) => mod.handlePaRtcHostEvent(event))
          .catch(() => {
            // catch-ok: 可选 WebRTC 宿主异常不得影响主 UI 链路
          });
        return;
      }
      if (event.type === "node_events") {
        if (cachedRuntime) {
          cachedRuntime.handleNodeEvents(rtCtx, event);
        } else {
          enqueueRuntimeEvent((rt) => rt.handleNodeEvents(rtCtx, event));
        }
      }
    }
  };
};
