import crypto from "node:crypto";

/**
 * 计算用户消息文本的稳定 12 位十六进制摘要，用于与 Harness `/equaxis-trace queue` 路由表精准配对。
 * @param {unknown} text
 * @returns {string}
 */
export function computeTraceMsgHash(text) {
  return crypto
    .createHash("sha256")
    .update(String(text ?? "").trim(), "utf8")
    .digest("hex")
    .slice(0, 12);
}

export function formatTraceSyncKey(traceContext) {
  const traceId = typeof traceContext?.traceId === "string" ? traceContext.traceId.trim().toLowerCase() : "";
  if (!traceId) return "";
  const parentSpanId =
    typeof (traceContext?.parentSpanId ?? traceContext?.spanId) === "string"
      ? String(traceContext.parentSpanId ?? traceContext.spanId).trim().toLowerCase()
      : "";
  return parentSpanId ? `${traceId}:${parentSpanId}` : traceId;
}

/**
 * 仅把严格形态的 `/command` 视作斜杠命令，避免 `/tmp/foo.txt`、`/etc/hosts` 等路径文本被误判跳过同步。
 */
export function isLeadingSlashCommand(text) {
  const trimmed = String(text ?? "").trimStart();
  if (!trimmed.startsWith("/")) return false;
  const firstToken = trimmed.slice(1).split(/\s/, 1)[0] ?? "";
  return Boolean(firstToken) && !firstToken.includes("/");
}

async function ensureTraceCommandSupported(sendRpc, supportsTraceCommand) {
  if (supportsTraceCommand !== null) return supportsTraceCommand;
  const cmdsResp = await sendRpc({ type: "get_commands" }, 3000).catch(() => null);
  if (!cmdsResp?.success) {
    // 超时或探测失败不固化否定缓存，允许下次请求恢复重新探测
    return null;
  }
  const rawCommands = Array.isArray(cmdsResp?.data?.commands)
    ? cmdsResp.data.commands
    : Array.isArray(cmdsResp?.data)
      ? cmdsResp.data
      : [];
  // 严格校验 source === "extension"，防止同名 prompt 模板或无来源伪命令误认
  return rawCommands.some((c) => {
    if (typeof c?.name !== "string" || c?.source !== "extension") return false;
    return c.name.replace(/^\//, "") === "equaxis-trace";
  });
}

async function sendTraceSlashCommand(sendRpc, cmd) {
  const resp = await sendRpc({ type: "prompt", message: cmd }, 5000).catch(() => null);
  return Boolean(resp?.success) && resp?.data?.disposition === "handled";
}

/**
 * 通过 Pi RPC 的 `get_commands` + `/equaxis-trace context <traceId> [parentSpanId]`
 * 将本轮追踪上下文热同步到常驻或预热的子进程中（仅支持扩展级命令且处置为 handled 时确认成功）。
 */
export async function syncTraceContextViaRpc({
  sendRpc,
  traceContext,
  supportsTraceCommand = null,
  syncedTraceKey = ""
}) {
  const traceId = typeof traceContext?.traceId === "string" ? traceContext.traceId.trim().toLowerCase() : "";
  const parentSpanId =
    typeof (traceContext?.parentSpanId ?? traceContext?.spanId) === "string"
      ? String(traceContext.parentSpanId ?? traceContext.spanId).trim().toLowerCase()
      : "";
  const nextKey = formatTraceSyncKey({ traceId, parentSpanId });
  if (!nextKey || nextKey === syncedTraceKey) {
    return { synced: nextKey === syncedTraceKey && Boolean(nextKey), supportsTraceCommand, traceKey: syncedTraceKey };
  }

  const supported = await ensureTraceCommandSupported(sendRpc, supportsTraceCommand);
  if (supported !== true) {
    return { synced: false, supportsTraceCommand: supported, traceKey: syncedTraceKey };
  }

  const cmd = parentSpanId
    ? `/equaxis-trace context ${traceId} ${parentSpanId}`
    : `/equaxis-trace context ${traceId}`;
  const ok = await sendTraceSlashCommand(sendRpc, cmd);
  return {
    synced: ok,
    supportsTraceCommand: true,
    traceKey: ok ? nextKey : syncedTraceKey
  };
}

/**
 * 协调单个 Pi RPC 会话在空闲/运行中/排队消费时的 Trace 上下文路由状态机：
 * - 空闲带外部 Trace：立即发 `/equaxis-trace context`；
 * - 空闲无外部 Trace（若此前绑定过外部 Trace）：发 `/equaxis-trace clear` 隔离重置；
 * - 运行中排队（steer/followUp）：提前发送 `/equaxis-trace queue <behavior> <msgHash> <traceId|none> [parentSpanId]`，
 *   严禁在入队阶段覆写正在执行的当前回合 Trace，改由 Harness 在真实 `message_start(user)` 消费时原地切换。
 */
export function createRpcTraceCoordinator({ getIsAlive, sendRpc, maxQueueSize = 64 }) {
  const cap = Number.isInteger(maxQueueSize) && maxQueueSize > 0 ? maxQueueSize : 64;
  let supportsTraceCommand = null;
  let syncedTraceKey = "";
  let remoteTraceDirty = false;
  let remoteQueuedCount = 0;
  let remoteQueueUncertain = false;
  let unconsumedInitialUserMsgs = 0;

  const ensureSupported = async () => {
    const supported = await ensureTraceCommandSupported(sendRpc, supportsTraceCommand);
    supportsTraceCommand = supported;
    return supported === true;
  };

  const syncImmediate = async (traceContext) => {
    if (!getIsAlive() || !traceContext?.traceId) return false;
    const res = await syncTraceContextViaRpc({
      sendRpc,
      traceContext,
      supportsTraceCommand,
      syncedTraceKey: remoteTraceDirty ? "" : syncedTraceKey
    });
    supportsTraceCommand = res.supportsTraceCommand;
    syncedTraceKey = res.traceKey;
    if (res.synced) {
      remoteTraceDirty = false;
    }
    return res.synced;
  };

  const clearImmediate = async () => {
    if (!getIsAlive() || (!syncedTraceKey && !remoteTraceDirty)) return false;
    if (!(await ensureSupported())) return false;
    const ok = await sendTraceSlashCommand(sendRpc, "/equaxis-trace clear");
    if (ok) {
      syncedTraceKey = "";
      remoteTraceDirty = false;
    }
    return ok;
  };

  const sendQueueClear = async () => {
    if (remoteQueuedCount <= 0 && !remoteQueueUncertain) return false;
    if (!getIsAlive()) {
      remoteQueuedCount = 0;
      remoteQueueUncertain = false;
      return false;
    }
    if (!(await ensureSupported())) return false;
    const ok = await sendTraceSlashCommand(sendRpc, "/equaxis-trace clear-queue");
    if (ok) {
      remoteQueuedCount = 0;
      remoteQueueUncertain = false;
    }
    return ok;
  };

  const syncIdleTrace = async (traceContext) => {
    if (remoteQueuedCount > 0 || remoteQueueUncertain) {
      await sendQueueClear();
    }
    if (formatTraceSyncKey(traceContext)) {
      await syncImmediate(traceContext);
    } else if (syncedTraceKey || remoteTraceDirty) {
      await clearImmediate();
    }
  };

  const enqueueRemote = async ({ behavior, msgHash, traceContext }) => {
    if (!getIsAlive() || !msgHash) return null;
    if (!(await ensureSupported())) return null;
    const traceId = typeof traceContext?.traceId === "string" ? traceContext.traceId.trim().toLowerCase() : "";
    const parentSpanId =
      typeof (traceContext?.parentSpanId ?? traceContext?.spanId) === "string"
        ? String(traceContext.parentSpanId ?? traceContext.spanId).trim().toLowerCase()
        : "";
    const tracePart = traceId ? (parentSpanId ? `${traceId} ${parentSpanId}` : traceId) : "none";
    // 只要派出有远端副作用的 queue 命令，不论回执是否超时都必须置脏；若回执失败则标记远端队列待核销
    remoteTraceDirty = true;
    const ok = await sendTraceSlashCommand(sendRpc, `/equaxis-trace queue ${behavior} ${msgHash} ${tracePart}`);
    if (!ok) {
      remoteQueueUncertain = true;
      return null;
    }
    if (remoteQueuedCount < cap) remoteQueuedCount += 1;
    return { behavior, msgHash };
  };

  const dropRemote = async (queued) => {
    if (!queued || !getIsAlive()) return false;
    if (!(await ensureSupported())) return false;
    // 只要派出 drop 命令无论回执是否成功都置脏，回执失败时标记远端队列待核销
    remoteTraceDirty = true;
    const ok = await sendTraceSlashCommand(sendRpc, `/equaxis-trace drop ${queued.behavior} ${queued.msgHash}`);
    if (ok) {
      if (remoteQueuedCount > 0) remoteQueuedCount -= 1;
    } else {
      remoteQueueUncertain = true;
    }
    return ok;
  };

  return {
    resetOnStart(initialTraceContext) {
      syncedTraceKey = formatTraceSyncKey(initialTraceContext);
      supportsTraceCommand = null;
      remoteTraceDirty = false;
      remoteQueuedCount = 0;
      remoteQueueUncertain = false;
      unconsumedInitialUserMsgs = 0;
    },
    resetAll() {
      supportsTraceCommand = null;
      syncedTraceKey = "";
      remoteTraceDirty = false;
      remoteQueuedCount = 0;
      remoteQueueUncertain = false;
      unconsumedInitialUserMsgs = 0;
    },
    clearQueue() {
      unconsumedInitialUserMsgs = 0;
      if (remoteQueuedCount > 0 || remoteQueueUncertain) {
        void sendQueueClear().catch(() => false);
      }
    },
    onUserMessageStart() {
      if (unconsumedInitialUserMsgs > 0) {
        unconsumedInitialUserMsgs -= 1;
        return;
      }
      if (remoteQueuedCount > 0) {
        remoteQueuedCount -= 1;
        remoteTraceDirty = true;
      }
    },
    async preparePrompt({ isRunning, isSlashCmd, explicitTrace, message = "", streamingBehavior }) {
      const state = { remoteQueued: null, countedInitialUser: false, explicitTrace };
      if (!isRunning && !isSlashCmd) {
        await syncIdleTrace(explicitTrace);
        unconsumedInitialUserMsgs += 1;
        state.countedInitialUser = true;
      } else if (!isSlashCmd && isRunning) {
        const behavior = streamingBehavior === "followUp" ? "followUp" : "steer";
        const msgHash = computeTraceMsgHash(message);
        state.remoteQueued = await enqueueRemote({
          behavior,
          msgHash,
          traceContext: explicitTrace
        });
      }
      return state;
    },
    rollbackPromptStart(prep) {
      if (!prep) return;
      if (prep.remoteQueued) {
        const queued = prep.remoteQueued;
        prep.remoteQueued = null;
        void dropRemote(queued).catch(() => false);
      }
      if (prep.countedInitialUser && unconsumedInitialUserMsgs > 0) {
        unconsumedInitialUserMsgs -= 1;
      }
    },
    completePromptDisposition(prep, disposition) {
      if (disposition === "handled") {
        this.rollbackPromptStart(prep);
      }
    },
    async prepareStaleQueueRetry(prep) {
      if (prep) prep.remoteQueued = null;
      await syncIdleTrace(prep?.explicitTrace);
      unconsumedInitialUserMsgs += 1;
    },
    rollbackRetryStart() {
      if (unconsumedInitialUserMsgs > 0) unconsumedInitialUserMsgs -= 1;
    },
    async setTraceContext(traceContext, isRunning) {
      if (!traceContext?.traceId || !getIsAlive()) return false;
      if (isRunning) return false;
      return await syncImmediate(traceContext);
    }
  };
}
