import type { EquaxisDesktopApi, SwarmBoardMessage, SwarmOverviewSnapshot } from "@shared/protocol";
import type { SwarmRpcSchema } from "@shared/rpc/domains/swarm";
import { getDesktopClient } from "../../lib/client";
import { buildSessionDefaultSwarmId, resolveSwarmCwd } from "../../lib/swarm-sessions";
import { storeEpochs, type DesktopSliceCreator, type SwarmSlice } from "./types";

/** 局部扩展桌面 API 类型：在 `registry.ts` 统一注册前保持独立分支 `typecheck` 通过 */
type SwarmCapableApi = EquaxisDesktopApi & {
  [K in keyof SwarmRpcSchema]?: (params: SwarmRpcSchema[K]["params"]) => Promise<SwarmRpcSchema[K]["result"]>;
};

function mergeBoardMessages(
  prevList: readonly SwarmBoardMessage[] | undefined,
  nextList: readonly SwarmBoardMessage[] | undefined
): SwarmBoardMessage[] {
  const bySeq = new Map<number, SwarmBoardMessage>();
  for (const msg of prevList ?? []) bySeq.set(msg.seq, msg);
  for (const msg of nextList ?? []) bySeq.set(msg.seq, msg);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq).slice(-200);
}

function extractMentions(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/@([a-z0-9][a-z0-9_-]*|all)\b/gi)) {
    const token = m[1].toLowerCase();
    if (!out.includes(token)) out.push(token);
  }
  return out;
}

/** 创建 Equaxis Swarm 多智能体协同状态切片 */
export const createSwarmSlice: DesktopSliceCreator<SwarmSlice> = (set, get) => {
  const opSeqByKey = new Map<string, number>();
  const nextOpSeq = (key: string): number => {
    const seq = (opSeqByKey.get(key) ?? 0) + 1;
    opSeqByKey.set(key, seq);
    return seq;
  };
  const isCurrentOp = (key: string, seq: number, wsEpoch: number): boolean =>
    storeEpochs.workspace === wsEpoch && opSeqByKey.get(key) === seq;

  const runTracked = async <T>(
    action: string,
    opKey: string,
    fn: (isCurrent: () => boolean) => Promise<T>,
    fallback: T,
    trackLoading = false
  ): Promise<T> => {
    const wsEpoch = storeEpochs.workspace;
    const seq = nextOpSeq(opKey);
    const isCurrent = () => isCurrentOp(opKey, seq, wsEpoch);
    set(trackLoading ? { swarmLoading: true, swarmError: null } : { swarmError: null });
    try {
      return await fn(isCurrent);
    } catch (err) {
      if (isCurrent()) set({ swarmError: err instanceof Error ? err.message : String(err) });
      console.warn("[swarm-slice] action failed:", action, err);
      return fallback;
    } finally {
      if (trackLoading && isCurrent()) set({ swarmLoading: false });
    }
  };

  return {
    swarmsById: {},
    activeSwarmId: null,
    selectedWorkerDiff: null,
    swarmLoading: false,
    swarmError: null,

    setActiveSwarmId: (swarmId) => set({ activeSwarmId: swarmId || null, selectedWorkerDiff: null }),
    clearSelectedWorkerDiff: () => set({ selectedWorkerDiff: null }),
    clearSwarmError: () => set({ swarmError: null }),

    applySwarmUpdate: (overview, opts) => {
      const swarmId = typeof overview?.swarmId === "string" ? overview.swarmId.trim() : "";
      if (!swarmId) return;
      set((state) => {
        const prev = state.swarmsById[swarmId];
        const mergedBoard = mergeBoardMessages(prev?.board, overview.board);
        const lastSeq = mergedBoard.length > 0 ? mergedBoard[mergedBoard.length - 1].seq : 0;
        const resolvedSessionId = overview.sessionId ?? prev?.sessionId;
        const belongsToActive = !state.activeSessionId || (resolvedSessionId ? resolvedSessionId === state.activeSessionId : swarmId === buildSessionDefaultSwarmId(state.activeSessionId));
        const shouldAutoSelect = opts?.autoSelect === true ? true : opts?.autoSelect === false ? Boolean(state.activeSessionId && belongsToActive) : belongsToActive;
        return {
          swarmsById: {
            ...state.swarmsById,
            [swarmId]: {
              ...prev, ...overview, swarmId,
              ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
              plan: overview.plan ?? prev?.plan ?? null,
              workers: Array.isArray(overview.workers) ? overview.workers : prev?.workers ?? [],
              board: mergedBoard, headSeq: Math.max(prev?.headSeq ?? 0, overview.headSeq ?? 0, lastSeq),
              updatedAt: overview.updatedAt || new Date().toISOString()
            }
          },
          activeSwarmId: state.activeSwarmId ?? (shouldAutoSelect ? swarmId : null)
        };
      });
    },

    appendSwarmBoardMessage: (swarmIdRaw, message, opts) => {
      const swarmId = (typeof swarmIdRaw === "string" ? swarmIdRaw.trim() : "") || message.swarmId?.trim();
      if (!swarmId || !message) return;
      set((state) => {
        const nowIso = new Date().toISOString();
        const prev = state.swarmsById[swarmId] ?? { swarmId, workers: [], board: [], headSeq: 0, updatedAt: nowIso };
        const shouldAutoSelect = opts?.autoSelect ?? true;
        return {
          swarmsById: {
            ...state.swarmsById,
            [swarmId]: {
              ...prev,
              board: mergeBoardMessages(prev.board, [{ ...message, swarmId }]),
              headSeq: Math.max(prev.headSeq ?? 0, message.seq),
              updatedAt: message.createdAt || nowIso
            }
          },
          activeSwarmId: state.activeSwarmId ?? (shouldAutoSelect ? swarmId : null)
        };
      });
    },

    loadSwarmsList: async (cwdOverride) => {
      const api = getDesktopClient() as SwarmCapableApi;
      if (typeof api.swarmList !== "function") return Object.values(get().swarmsById);
      return await runTracked("loadSwarmsList", "list", async (isCurrent) => {
        const res = await api.swarmList!({ cwd: cwdOverride ?? resolveSwarmCwd(get()) });
        if (!isCurrent()) return Object.values(get().swarmsById);
        if (res?.ok && Array.isArray(res.swarms)) {
          for (const item of res.swarms) get().applySwarmUpdate(item, { autoSelect: false });
          return res.swarms;
        }
        if (res?.error) set({ swarmError: res.error });
        return Object.values(get().swarmsById);
      }, Object.values(get().swarmsById), true);
    },

    loadSwarmOverview: async (swarmId, cwdOverride) => {
      const cleanId = swarmId.trim();
      if (!cleanId) return null;
      const api = getDesktopClient() as SwarmCapableApi;
      if (typeof api.swarmOverview !== "function") return get().swarmsById[cleanId] ?? null;
      return await runTracked("loadSwarmOverview", `overview:${cleanId}`, async (isCurrent) => {
        const res = await api.swarmOverview!({ swarmId: cleanId, cwd: cwdOverride ?? resolveSwarmCwd(get(), cleanId) });
        if (!isCurrent()) return get().swarmsById[cleanId] ?? null;
        if (res?.ok && res.overview) {
          get().applySwarmUpdate(res.overview, { autoSelect: true });
          return get().swarmsById[cleanId] ?? res.overview;
        }
        if (res?.error) set({ swarmError: res.error });
        return get().swarmsById[cleanId] ?? null;
      }, get().swarmsById[cleanId] ?? null, true);
    },

    postSwarmMessage: async ({ swarmId, text, agent = "human", cwd }) => {
      const cleanId = swarmId.trim();
      const cleanText = text.trim();
      if (!cleanId || !cleanText) return null;
      const api = getDesktopClient() as SwarmCapableApi;
      if (typeof api.swarmPost === "function") {
        return await runTracked("postSwarmMessage", `post:${cleanId}`, async (isCurrent) => {
          const res = await api.swarmPost!({ swarmId: cleanId, cwd: cwd ?? resolveSwarmCwd(get(), cleanId), text: cleanText, agent, msgKind: "human" });
          if (!isCurrent()) return null;
          if (res?.ok && res.message) { get().appendSwarmBoardMessage(cleanId, res.message); return res.message; }
          if (res?.error) set({ swarmError: res.error });
          return null;
        }, null);
      }
      const nowIso = new Date().toISOString();
      const localMsg: SwarmBoardMessage = { seq: (get().swarmsById[cleanId]?.headSeq ?? 0) + 1, swarmId: cleanId, agent, text: cleanText, time: nowIso, createdAt: nowIso, mentions: extractMentions(cleanText), msgKind: "human" };
      get().appendSwarmBoardMessage(cleanId, localMsg);
      return localMsg;
    },

    switchSwarmWorkerModel: async ({ swarmId, workerName, model, cwd }) => {
      const api = getDesktopClient() as SwarmCapableApi;
      if (typeof api.swarmSwitchModel === "function") {
        return await runTracked("switchSwarmWorkerModel", `switchModel:${swarmId}:${workerName}`, async (isCurrent) => {
          const res = await api.swarmSwitchModel!({ swarmId, cwd: cwd ?? resolveSwarmCwd(get(), swarmId), name: workerName, workerName, model });
          if (!isCurrent()) return null;
          if (res?.ok && res.overview) { get().applySwarmUpdate(res.overview); return get().swarmsById[swarmId] ?? res.overview; }
          if (res?.error) set({ swarmError: res.error });
          return null;
        }, null);
      }
      const prev = get().swarmsById[swarmId];
      if (!prev) return null;
      const updated: SwarmOverviewSnapshot = { ...prev, workers: prev.workers.map((w) => (w.name === workerName ? { ...w, model } : w)), updatedAt: new Date().toISOString() };
      get().applySwarmUpdate(updated);
      return updated;
    },

    killSwarmWorker: async ({ swarmId, workerName, force = false, cwd }) => {
      const api = getDesktopClient() as SwarmCapableApi;
      if (typeof api.swarmKillWorker !== "function") {
        const prev = get().swarmsById[swarmId];
        if (!prev) return { ok: false, error: "Swarm not found" };
        get().applySwarmUpdate({ ...prev, workers: prev.workers.map((w) => (w.name === workerName ? { ...w, state: "killed" } : w)), updatedAt: new Date().toISOString() });
        return { ok: true };
      }
      return await runTracked<{ ok: boolean; error?: string; blockedByDirty?: boolean }>("killSwarmWorker", `kill:${swarmId}:${workerName}`, async (isCurrent) => {
        const res = await api.swarmKillWorker!({ swarmId, cwd: cwd ?? resolveSwarmCwd(get(), swarmId), name: workerName, workerName, force });
        if (!isCurrent()) return { ok: false, error: "Stale swarm operation" };
        if (res?.overview) get().applySwarmUpdate(res.overview);
        if (!res?.ok && res?.error) set({ swarmError: res.error });
        return { ok: Boolean(res?.ok), blockedByDirty: res?.blockedByDirty, error: res?.error };
      }, { ok: false, error: get().swarmError ?? "Kill worker failed" });
    },

    loadSwarmWorktreeDiff: async ({ swarmId, workerName, cwd }) => {
      const api = getDesktopClient() as SwarmCapableApi;
      if (typeof api.swarmWorktreeDiff !== "function") return null;
      return await runTracked("loadSwarmWorktreeDiff", "diff", async (isCurrent) => {
        const diff = await api.swarmWorktreeDiff!({ swarmId, cwd: cwd ?? resolveSwarmCwd(get(), swarmId), name: workerName, workerName });
        if (!isCurrent()) return null;
        set({ selectedWorkerDiff: diff });
        if (!diff.ok && diff.error) set({ swarmError: diff.error });
        return diff;
      }, null);
    },

    mergeSwarmWorktree: async ({ swarmId, workerName, targetBranch, dryRun, cwd }) => {
      const api = getDesktopClient() as SwarmCapableApi;
      if (typeof api.swarmWorktreeMerge !== "function") return null;
      return await runTracked("mergeSwarmWorktree", `merge:${swarmId}:${workerName}`, async (isCurrent) => {
        const res = await api.swarmWorktreeMerge!({ swarmId, cwd: cwd ?? resolveSwarmCwd(get(), swarmId), name: workerName, workerName, targetBranch, dryRun });
        if (!isCurrent()) return null;
        if (res?.ok && res.merged) await get().loadSwarmOverview(swarmId, cwd);
        else if (res?.error) set({ swarmError: res.error });
        return res;
      }, null);
    }
  };
};
