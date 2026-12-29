import crypto from "node:crypto";
import {
  applyEncryptedOfflineOps,
  buildEncryptedPersonalSnapshot,
  buildPersonalSyncPayload,
  getOrCreatePersonalSyncKey
} from "./sync-bridge.mjs";
import { readPersonalProfile } from "./profile-store.mjs";

const DEFAULT_PERSONAL_SYNC_INTERVAL_MS = 5_000;

function computePayloadDigest(payload) {
  const { exportedAt: _ignored, ...stable } = payload ?? {};
  return crypto.createHash("sha256").update(JSON.stringify(stable), "utf8").digest("hex");
}

/**
 * Primary Node 端到端加密个人状态同步控制器（供 `uplink.mjs` 与桌面 `PaFleetManager` 共用）：
 * - 仅当 `profile.nodeRole === "primary"` 时激活，非主节点静默不越权；
 * - 连接 Relay 后自动推送初始加密快照并触发 `personal_offline_drain` 消费手机离线操作；
 * - 收到 `personal_offline_available` 实时拉取离线批次，解密落盘后回发 `personal_offline_ack` 并回推最新快照；
 * - 后台按内容指纹防重检测本地个人待办/提醒/收件箱变化，有变化才加密重推。
 */
export function createPrimaryPersonalSyncController({
  homeDir,
  env = process.env,
  platform = process.platform,
  sendFrame,
  intervalMs = DEFAULT_PERSONAL_SYNC_INTERVAL_MS,
  onLog = () => {}
} = {}) {
  let syncTimer = null;
  let active = false;
  let pushing = false;
  let draining = false;
  let lastDigest = "";
  let lastSyncedAt = null;
  let lastRev = 0;
  let lastError = null;
  let currentKeyId = "";

  function isPrimaryNode() {
    try {
      return readPersonalProfile({ homeDir, env, platform }).nodeRole === "primary";
    } catch {
      // catch-ok: profile read failure fails closed to non-primary
      return false;
    }
  }

  function resolveKey() {
    const k = getOrCreatePersonalSyncKey({ homeDir, env });
    currentKeyId = k.keyId;
    return k;
  }

  async function pushSnapshot(force = false) {
    if (!active || pushing) return false;
    if (!isPrimaryNode()) return false;
    pushing = true;
    try {
      const payload = buildPersonalSyncPayload({ homeDir, env, platform });
      const digest = computePayloadDigest(payload);
      if (!force && digest === lastDigest) return false;
      const { keyB64, keyId } = resolveKey();
      const envelope = await buildEncryptedPersonalSnapshot({
        homeDir,
        env,
        platform,
        keyB64,
        keyId
      });
      const sent = Boolean(sendFrame({ type: "personal_snapshot_push", envelope }));
      if (sent) {
        lastDigest = digest;
        lastRev = envelope.rev;
        lastSyncedAt = envelope.updatedAt;
        lastError = null;
      }
      return sent;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      onLog("warn", "personal_sync_push_failed", { error: lastError });
      return false;
    } finally {
      pushing = false;
    }
  }

  function requestOfflineDrain() {
    if (!active || !isPrimaryNode()) return false;
    return Boolean(sendFrame({ type: "personal_offline_drain" }));
  }

  async function handleOfflineBatch(frame) {
    if (!active || draining || !isPrimaryNode()) return;
    const ops = Array.isArray(frame?.ops) ? frame.ops : [];
    if (ops.length === 0) return;
    draining = true;
    try {
      const { keyB64 } = resolveKey();
      const applied = await applyEncryptedOfflineOps({ homeDir, env, platform, keyB64 }, ops);
      const ackIds = [...new Set([...applied.appliedOpIds, ...applied.skippedOpIds])];
      if (ackIds.length > 0) {
        sendFrame({ type: "personal_offline_ack", opIds: ackIds });
      }
      if (applied.appliedOpIds.length > 0) {
        await pushSnapshot(true);
      }
      if (applied.rejected.length > 0) {
        onLog("warn", "personal_sync_offline_ops_rejected", {
          count: applied.rejected.length,
          reasons: applied.rejected.slice(0, 5)
        });
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      onLog("warn", "personal_sync_batch_failed", { error: lastError });
    } finally {
      draining = false;
    }
  }

  function handleFrame(frame) {
    const type = String(frame?.type ?? "");
    if (type === "personal_offline_available") {
      requestOfflineDrain();
      return true;
    }
    if (type === "personal_offline_batch") {
      void handleOfflineBatch(frame);
      return true;
    }
    if (type === "personal_sync_ack") {
      if (frame.ok === false) {
        lastError = String(frame.error ?? "personal_sync_rejected");
      } else {
        lastError = null;
        if (typeof frame.rev === "number") lastRev = frame.rev;
        lastSyncedAt = new Date().toISOString();
      }
      return true;
    }
    return false;
  }

  function start() {
    stop();
    if (!isPrimaryNode()) return false;
    active = true;
    lastDigest = "";
    void pushSnapshot(true);
    requestOfflineDrain();
    const safeMs = Number.isFinite(intervalMs) && intervalMs >= 500 ? Math.floor(intervalMs) : DEFAULT_PERSONAL_SYNC_INTERVAL_MS;
    syncTimer = setInterval(() => {
      void pushSnapshot(false);
    }, safeMs);
    syncTimer.unref?.();
    return true;
  }

  function stop() {
    active = false;
    if (syncTimer) {
      clearInterval(syncTimer);
      syncTimer = null;
    }
  }

  function getStatus() {
    return {
      active,
      keyId: currentKeyId,
      lastRev,
      lastSyncedAt,
      lastError
    };
  }

  return {
    start,
    stop,
    pushNow: (force = true) => pushSnapshot(force),
    requestOfflineDrain,
    handleFrame,
    getStatus
  };
}
