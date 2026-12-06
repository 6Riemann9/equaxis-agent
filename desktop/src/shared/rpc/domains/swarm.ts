import type {
  SwarmBoardMessage,
  SwarmOverviewSnapshot,
  SwarmWorktreeDiffResult,
  SwarmWorktreeMergeResult
} from "../../protocol.js";

/** Swarm 多智能体协同领域 RPC 方法列表（供后续注册表统一接入） */
export const SWARM_RPC_METHODS = [
  "swarmList",
  "swarmOverview",
  "swarmBoardRead",
  "swarmPost",
  "swarmSwitchModel",
  "swarmKillWorker",
  "swarmWorktreeDiff",
  "swarmWorktreeMerge"
] as const;

/** Swarm 领域强类型 RPC 参数与返回值契约 */
export interface SwarmRpcSchema {
  swarmList: {
    params: { cwd?: string };
    result: { ok: boolean; swarms: SwarmOverviewSnapshot[]; error?: string };
  };
  swarmOverview: {
    params: { swarmId: string; cwd?: string };
    result: { ok: boolean; overview: SwarmOverviewSnapshot | null; error?: string };
  };
  swarmBoardRead: {
    params: { swarmId: string; cwd?: string; since?: number; limit?: number; seqs?: number[] };
    result: { ok: boolean; messages: SwarmBoardMessage[]; headSeq: number; error?: string };
  };
  swarmPost: {
    params: { swarmId: string; cwd?: string; text: string; agent?: string; msgKind?: string };
    result: { ok: boolean; message?: SwarmBoardMessage; headSeq?: number; error?: string };
  };
  swarmSwitchModel: {
    params: { swarmId: string; cwd?: string; name?: string; workerName?: string; model: string };
    result: { ok: boolean; overview?: SwarmOverviewSnapshot | null; error?: string };
  };
  swarmKillWorker: {
    params: { swarmId: string; cwd?: string; name?: string; workerName?: string; force?: boolean };
    result: { ok: boolean; overview?: SwarmOverviewSnapshot | null; blockedByDirty?: boolean; error?: string };
  };
  swarmWorktreeDiff: {
    params: { swarmId: string; cwd?: string; name?: string; workerName?: string };
    result: SwarmWorktreeDiffResult;
  };
  swarmWorktreeMerge: {
    params: { swarmId: string; cwd?: string; name?: string; workerName?: string; targetBranch?: string; dryRun?: boolean };
    result: SwarmWorktreeMergeResult;
  };
}
