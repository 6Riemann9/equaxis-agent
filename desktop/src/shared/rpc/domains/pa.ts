import type {
  PaAuthorizedDevice,
  PaDesktopConfigUpdateInput,
  PaDispatchStatusResult,
  PaFleetState,
  PaNodeProject,
  PaPairingTicket,
  PaPendingPairRequest,
  PaRemoteControlInput,
  PaRemoteControlResult,
  PaRemoteDiffFileResult,
  PaRemoteDiffOverview,
  PaRemoteDispatchResult,
  PaRemoteFilesListResult,
  PaRemoteHistoryResult,
  PaRemoteModelsResult,
  PaRemoteReadFileResult,
  PaRemoteResolveApprovalInput,
  PaRemoteSessionSummary,
  PaResumeSessionResult,
  PaStateSnapshot,
  PermissionMode
} from "../../protocol.js";

/** PA 多机远控与手机协同领域 RPC 方法列表（单一事实来源） */
export const PA_RPC_METHODS = [
  "paGetState",
  "paUpdateConfig",
  "paConnectNode",
  "paDisconnectNode",
  "paConnectFleet",
  "paDisconnectFleet",
  "paRemoteListSessions",
  "paRemoteReadHistory",
  "paRemoteGetModels",
  "paRemoteDispatch",
  "paRemoteAbort",
  "paRemoteSetControl",
  "paRemoteResolveApproval",
  "paRemoteGetDiff",
  "paRemoteGetDiffFile",
  "paRemoteListFiles",
  "paRemoteReadFile",
  "paRemoteOfflineAction",
  "paPairCreate",
  "paPairClaim",
  "paPairApprove",
  "paPairReject",
  "paListDevices",
  "paRevokeDevice",
  "paRemoteDispatchStatus",
  "paRemoteResumeSession",
  "paRtcSendSignal",
  "paRtcInboundFrame"
] as const;

/** PA 领域强类型 RPC 参数与返回值契约 */
export interface PaRpcSchema {
  paGetState: {
    params: void;
    result: PaStateSnapshot;
  };
  paUpdateConfig: {
    params: PaDesktopConfigUpdateInput;
    result: PaStateSnapshot;
  };
  paConnectNode: {
    params?: {
      relayUrl?: string;
      token?: string;
      nodeName?: string;
      projects?: PaNodeProject[];
    };
    result: PaStateSnapshot;
  };
  paDisconnectNode: {
    params?: { disableAutoConnect?: boolean };
    result: PaStateSnapshot;
  };
  paConnectFleet: {
    params?: { relayUrl?: string; token?: string };
    result: PaStateSnapshot;
  };
  paDisconnectFleet: {
    params?: { disableAutoConnect?: boolean };
    result: PaStateSnapshot;
  };
  paRemoteListSessions: {
    params: {
      nodeId: string;
      cwd?: string;
      limit?: number;
      offset?: number;
      query?: string;
    };
    result: {
      sessions: PaRemoteSessionSummary[];
      total: number;
    };
  };
  paRemoteReadHistory: {
    params: {
      nodeId: string;
      sessionId?: string;
      sessionFile: string;
      limit?: number;
      beforeIndex?: number;
    };
    result: PaRemoteHistoryResult;
  };
  paRemoteGetModels: {
    params: {
      nodeId: string;
      cwd?: string;
    };
    result: PaRemoteModelsResult;
  };
  paRemoteDispatch: {
    params: {
      nodeId: string;
      prompt: string;
      cwd?: string;
      sessionId?: string;
      sessionFile?: string;
      permissionMode?: PermissionMode | string;
      model?: { provider: string; modelId: string };
      thinkingLevel?: string;
      streamingBehavior?: "steer" | "followUp";
    };
    result: PaRemoteDispatchResult;
  };
  paRemoteAbort: {
    params: {
      nodeId: string;
      sessionId: string;
    };
    result: { ok: boolean };
  };
  paRemoteSetControl: {
    params: PaRemoteControlInput;
    result: PaRemoteControlResult;
  };
  paRemoteResolveApproval: {
    params: PaRemoteResolveApprovalInput;
    result: { ok: boolean; error?: string };
  };
  paRemoteGetDiff: {
    params: {
      nodeId: string;
      cwd?: string;
    };
    result: PaRemoteDiffOverview;
  };
  paRemoteGetDiffFile: {
    params: {
      nodeId: string;
      cwd?: string;
      filePath: string;
      staged?: boolean;
    };
    result: PaRemoteDiffFileResult;
  };
  paRemoteListFiles: {
    params: {
      nodeId: string;
      cwd?: string;
      dirPath?: string;
      maxDepth?: number;
    };
    result: PaRemoteFilesListResult;
  };
  paRemoteReadFile: {
    params: {
      nodeId: string;
      cwd?: string;
      filePath: string;
    };
    result: PaRemoteReadFileResult;
  };
  paRemoteOfflineAction: {
    params: {
      id: string;
      action: "flush" | "drop";
    };
    result: {
      ok: boolean;
      fleet: PaFleetState;
    };
  };
  paPairCreate: {
    params?: {
      relayUrl?: string;
      ttlMs?: number;
    };
    result: PaPairingTicket & { relayUrl: string };
  };
  paPairClaim: {
    params: {
      pairCode: string;
      relayUrl?: string;
      deviceName?: string;
      waitForApproval?: boolean;
      timeoutMs?: number;
    };
    result: {
      ok: boolean;
      pairId: string;
      verifyCode: string;
      expiresAt: string;
      approved?: boolean;
      deviceId?: string;
      error?: string;
    };
  };
  paPairApprove: {
    params: {
      pairId: string;
    };
    result: {
      ok: boolean;
      device?: PaAuthorizedDevice;
    };
  };
  paPairReject: {
    params: {
      pairId: string;
    };
    result: {
      ok: boolean;
    };
  };
  paListDevices: {
    params: void;
    result: {
      devices: PaAuthorizedDevice[];
      pendingPairs: PaPendingPairRequest[];
    };
  };
  paRevokeDevice: {
    params: {
      deviceId: string;
    };
    result: {
      ok: boolean;
      deviceId: string;
    };
  };
  paRemoteDispatchStatus: {
    params: {
      nodeId: string;
      cmdId: string;
    };
    result: PaDispatchStatusResult;
  };
  paRemoteResumeSession: {
    params: {
      nodeId: string;
      sessionId: string;
      streamId?: string;
      lastSeq?: number;
    };
    result: PaResumeSessionResult;
  };
  paRtcSendSignal: {
    params: {
      connGen: string;
      targetDeviceId: string;
      targetNodeId?: string;
      signalType: "offer" | "answer" | "candidate" | "bye";
      payload: unknown;
      expiresAt?: number;
    };
    result: {
      ok: boolean;
    };
  };
  paRtcInboundFrame: {
    params: {
      connGen: string;
      peerDeviceId: string;
      frame: Record<string, unknown>;
    };
    result: {
      ok: boolean;
      error?: string;
    };
  };
}
