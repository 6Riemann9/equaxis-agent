import crypto from "node:crypto";
import {
  canActAsPaNodeRole,
  createPairClaimRateLimiter,
  normalizePairClaimInput
} from "#protocol/pa-relay-security";
import {
  MAX_PAIR_ATTEMPTS,
  PAIR_TTL_MS,
  computePairVerifyCode,
  generateDeviceToken,
  generatePairCode
} from "./protocol.mjs";

export function sha256Hex(value) {
  return crypto.createHash("sha256").update(String(value ?? ""), "utf8").digest("hex");
}

export function timingEqualString(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const bufA = crypto.createHash("sha256").update(a, "utf8").digest();
  const bufB = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * 进程内 + JSON 落盘的 PA 设备凭证与一次性配对票据存储（用于 local-relay）。
 * 覆盖：6 位配对码（5 分钟有效、连错 5 次作废）、单次消费、4 位核对码与单设备撤销。
 */
export function createLocalPairingStore({
  masterToken,
  initialDevices = [],
  onChanged = () => {}
}) {
  /** @type {Map<string, any>} */
  const devices = new Map();
  /** @type {Map<string, any>} */
  const pairings = new Map();
  const claimRateLimiter = createPairClaimRateLimiter({
    maxAttempts: MAX_PAIR_ATTEMPTS,
    windowMs: PAIR_TTL_MS
  });

  for (const d of initialDevices) {
    if (d?.deviceId && d?.tokenHash) {
      devices.set(String(d.deviceId), { ...d });
    }
  }

  const cleanupExpired = (nowMs = Date.now()) => {
    let changed = false;
    for (const p of pairings.values()) {
      const exp = Date.parse(p.expiresAt);
      if (
        (p.status === "open" || p.status === "pending_approval" || p.status === "approved") &&
        Number.isFinite(exp) &&
        nowMs > exp
      ) {
        p.status = "expired";
        delete p.pendingDeviceToken;
        delete p.pendingApprovalSecret;
        changed = true;
      }
      if (nowMs - Date.parse(p.createdAt) > 24 * 3600_000) {
        pairings.delete(p.pairId);
        changed = true;
      }
    }
    if (changed) onChanged();
  };

  const authorizeToken = (candidateToken) => {
    const clean = typeof candidateToken === "string" ? candidateToken.trim() : "";
    if (!clean) return { ok: false };
    if (timingEqualString(clean, masterToken)) {
      return { ok: true, kind: "master", deviceId: null };
    }
    const candidateHash = sha256Hex(clean);
    const candBuf = Buffer.from(candidateHash, "hex");
    for (const d of devices.values()) {
      if (d.revokedAt) continue;
      if (typeof d.tokenHash !== "string" || d.tokenHash.length !== candidateHash.length) continue;
      const storedBuf = Buffer.from(d.tokenHash, "hex");
      if (candBuf.length === storedBuf.length && crypto.timingSafeEqual(candBuf, storedBuf)) {
        d.lastSeenAt = new Date().toISOString();
        return { ok: true, kind: "device", deviceId: d.deviceId, device: d };
      }
    }
    return { ok: false };
  };

  const createTicket = ({ ttlMs = PAIR_TTL_MS, createdByDeviceId = null } = {}) => {
    cleanupExpired();
    const clampedTtl = Math.max(30_000, Math.min(600_000, Number(ttlMs) || PAIR_TTL_MS));
    const pairId = `pr_${crypto.randomBytes(12).toString("hex")}`;
    let pairCode = generatePairCode();
    const activeCodes = new Set(
      [...pairings.values()].filter((p) => p.status === "open").map((p) => p.pairCode)
    );
    for (let i = 0; i < 8 && activeCodes.has(pairCode); i += 1) {
      pairCode = generatePairCode();
    }
    const now = Date.now();
    const record = {
      pairId,
      pairCode,
      status: "open",
      attempts: 0,
      maxAttempts: MAX_PAIR_ATTEMPTS,
      createdByDeviceId,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + clampedTtl).toISOString(),
      claim: null,
      pendingDeviceToken: null
    };
    pairings.set(pairId, record);
    onChanged();
    return {
      pairId: record.pairId,
      pairCode: record.pairCode,
      pairUrl: `#pair=${record.pairId}`,
      expiresAt: record.expiresAt,
      maxAttempts: record.maxAttempts
    };
  };

  const claimTicket = (rawClaim, { clientIp = "" } = {}) => {
    cleanupExpired();
    const normalized = normalizePairClaimInput(rawClaim);
    if (!normalized.ok) {
      return normalized;
    }
    const {
      deviceId: cleanDeviceId,
      deviceName: cleanName,
      role: cleanRole,
      platform,
      publicKey,
      pairId: rawPairId,
      pairCode: rawCode
    } = normalized.value;

    const cleanIp = String(clientIp ?? "").trim() || "unknown";
    const rateKey = `${cleanIp}|${cleanDeviceId}`;
    const nowMs = Date.now();
    if (claimRateLimiter.isLocked(rateKey, nowMs)) {
      return { ok: false, statusCode: 429, error: "pair_locked" };
    }

    let target = null;
    if (rawPairId) {
      target = pairings.get(rawPairId) ?? null;
      if (!target) {
        const failRes = claimRateLimiter.recordFailure(rateKey, nowMs);
        if (failRes.locked) {
          return { ok: false, statusCode: 429, error: "pair_locked" };
        }
        return { ok: false, statusCode: 404, error: "pair_not_found" };
      }
      if (target.status === "expired") {
        return { ok: false, statusCode: 410, error: "pair_expired" };
      }
      if (target.status === "locked") {
        return { ok: false, statusCode: 429, error: "pair_locked" };
      }
      if (target.status !== "open") {
        return { ok: false, statusCode: 409, error: "pair_already_used" };
      }
      if (rawCode && rawCode !== target.pairCode) {
        target.attempts += 1;
        if (target.attempts >= target.maxAttempts) {
          target.status = "locked";
          onChanged();
          return { ok: false, statusCode: 429, error: "pair_locked" };
        }
        onChanged();
        return { ok: false, statusCode: 401, error: "invalid_pair_code" };
      }
    } else {
      if (!/^\d{6}$/.test(rawCode)) {
        return { ok: false, statusCode: 400, error: "pairCode must be 6 digits" };
      }
      const openTickets = [...pairings.values()].filter((p) => p.status === "open");
      target = openTickets.find((p) => p.pairCode === rawCode) ?? null;
      if (!target) {
        // 仅当系统恰好仅有 1 张 open 票据时累计其失败次数防换 deviceId 暴力枚举；
        // 多张并发 open 票据并存时绝不连坐锁死无关票据，仅按发起 IP+deviceId 限流锁定。
        if (openTickets.length === 1) {
          const sole = openTickets[0];
          sole.attempts += 1;
          const locked = sole.attempts >= sole.maxAttempts;
          if (locked) sole.status = "locked";
          onChanged();
          return {
            ok: false,
            statusCode: locked ? 429 : 401,
            error: locked ? "pair_locked" : "invalid_pair_code"
          };
        }
        const failRes = claimRateLimiter.recordFailure(rateKey, nowMs);
        return {
          ok: false,
          statusCode: failRes.statusCode,
          error: failRes.error
        };
      }
    }

    claimRateLimiter.reset(rateKey);
    const verifyCode = computePairVerifyCode(target.pairId, cleanDeviceId);
    const claimSecret = `eqcs_${crypto.randomBytes(24).toString("base64url")}`;
    target.status = "pending_approval";
    target.claimSecretHash = sha256Hex(claimSecret);
    target.claim = {
      deviceId: cleanDeviceId,
      deviceName: cleanName,
      role: cleanRole,
      platform,
      ...(publicKey ? { publicKey } : {}),
      verifyCode,
      claimedAt: new Date().toISOString()
    };
    onChanged();
    return {
      ok: true,
      pairId: target.pairId,
      status: target.status,
      verifyCode,
      claimSecret,
      expiresAt: target.expiresAt,
      request: {
        pairId: target.pairId,
        deviceId: cleanDeviceId,
        deviceName: cleanName,
        role: cleanRole,
        verifyCode,
        platform: target.claim.platform,
        ...(target.claim.publicKey ? { publicKey: target.claim.publicKey } : {}),
        createdAt: target.claim.claimedAt,
        expiresAt: target.expiresAt
      }
    };
  };

  const approveTicket = ({ pairId }) => {
    cleanupExpired();
    const target = pairings.get(String(pairId ?? "").trim());
    if (!target) return { ok: false, statusCode: 404, error: "pair_not_found" };
    if (target.status === "expired") return { ok: false, statusCode: 410, error: "pair_expired" };
    if (target.status !== "pending_approval" || !target.claim) {
      return { ok: false, statusCode: 409, error: "pair_not_pending" };
    }

    const deviceToken = generateDeviceToken();
    const tokenHash = sha256Hex(deviceToken);
    const approvalSecret = canActAsPaNodeRole(target.claim.role) ? generateDeviceToken() : null;
    const nowIso = new Date().toISOString();
    const devRecord = {
      deviceId: target.claim.deviceId,
      name: target.claim.deviceName,
      role: target.claim.role,
      platform: target.claim.platform,
      tokenHash,
      ...(approvalSecret ? { approvalSecret } : {}),
      createdAt: nowIso,
      lastSeenAt: nowIso,
      revokedAt: null
    };
    devices.set(devRecord.deviceId, devRecord);
    target.status = "approved";
    target.pendingDeviceToken = deviceToken;
    target.pendingApprovalSecret = approvalSecret;
    onChanged();

    return {
      ok: true,
      pairId: target.pairId,
      device: {
        deviceId: devRecord.deviceId,
        name: devRecord.name,
        role: devRecord.role,
        platform: devRecord.platform,
        createdAt: devRecord.createdAt,
        lastSeenAt: devRecord.lastSeenAt,
        revokedAt: null
      }
    };
  };

  const rejectTicket = ({ pairId }) => {
    cleanupExpired();
    const target = pairings.get(String(pairId ?? "").trim());
    if (!target) return { ok: false, statusCode: 404, error: "pair_not_found" };
    if (target.status !== "pending_approval" && target.status !== "open") {
      return { ok: false, statusCode: 409, error: "pair_already_closed" };
    }
    target.status = "rejected";
    target.pendingDeviceToken = null;
    target.pendingApprovalSecret = null;
    onChanged();
    return { ok: true, pairId: target.pairId, status: "rejected" };
  };

  const readStatusAndConsumeToken = ({ pairId, deviceId, claimSecret = "" }) => {
    cleanupExpired();
    const target = pairings.get(String(pairId ?? "").trim());
    if (!target) return { ok: false, statusCode: 404, error: "pair_not_found" };
    const cleanDeviceId = String(deviceId ?? "").trim();
    if (target.claim && cleanDeviceId && target.claim.deviceId !== cleanDeviceId) {
      return { ok: false, statusCode: 403, error: "device_mismatch" };
    }
    const cleanSecret = String(claimSecret ?? "").trim();
    if (target.claimSecretHash) {
      if (!cleanSecret) {
        return { ok: false, statusCode: 403, error: "claim_secret_required" };
      }
      if (!timingEqualString(sha256Hex(cleanSecret), target.claimSecretHash)) {
        return { ok: false, statusCode: 403, error: "invalid_claim_secret" };
      }
    }
    if (target.status === "approved" && target.pendingDeviceToken && target.claim) {
      if (!cleanDeviceId || cleanDeviceId !== target.claim.deviceId) {
        return { ok: false, statusCode: 403, error: "device_id_required" };
      }
      const existingDevice = devices.get(target.claim.deviceId);
      if (existingDevice?.revokedAt) {
        target.status = "rejected";
        target.pendingDeviceToken = null;
        target.pendingApprovalSecret = null;
        onChanged();
        return { ok: false, statusCode: 403, error: "device_revoked" };
      }
      const deviceToken = target.pendingDeviceToken;
      const approvalSecret = target.pendingApprovalSecret || null;
      target.pendingDeviceToken = null;
      target.pendingApprovalSecret = null;
      target.status = "consumed";
      onChanged();
      return {
        ok: true,
        pairId: target.pairId,
        status: "approved",
        deviceId: target.claim.deviceId,
        role: target.claim.role,
        deviceToken,
        ...(approvalSecret ? { approvalSecret } : {}),
        expiresAt: target.expiresAt
      };
    }
    return {
      ok: true,
      pairId: target.pairId,
      status: target.status,
      expiresAt: target.expiresAt
    };
  };

  const revokeDevice = ({ deviceId }) => {
    const cleanId = String(deviceId ?? "").trim();
    const rec = devices.get(cleanId);
    if (!rec) return { ok: false, statusCode: 404, error: "device_not_found" };
    rec.revokedAt = new Date().toISOString();
    for (const p of pairings.values()) {
      if (
        p.claim?.deviceId === cleanId &&
        (p.status === "approved" || p.status === "pending_approval")
      ) {
        p.status = "rejected";
        p.pendingDeviceToken = null;
        p.pendingApprovalSecret = null;
      }
    }
    onChanged();
    return { ok: true, deviceId: cleanId, revokedAt: rec.revokedAt };
  };

  const listPendingPairs = () => {
    cleanupExpired();
    const out = [];
    for (const p of pairings.values()) {
      if (p.status === "pending_approval" && p.claim) {
        out.push({
          pairId: p.pairId,
          deviceId: p.claim.deviceId,
          deviceName: p.claim.deviceName,
          role: p.claim.role,
          verifyCode: p.claim.verifyCode,
          platform: p.claim.platform,
          ...(p.claim.publicKey ? { publicKey: p.claim.publicKey } : {}),
          createdAt: p.claim.claimedAt,
          expiresAt: p.expiresAt
        });
      }
    }
    return out;
  };

  const listDevices = (isOnlineFn = () => false) =>
    [...devices.values()].map((d) => ({
      deviceId: d.deviceId,
      name: d.name,
      role: d.role,
      platform: d.platform,
      createdAt: d.createdAt,
      lastSeenAt: d.lastSeenAt,
      revokedAt: d.revokedAt ?? null,
      online: !d.revokedAt && Boolean(isOnlineFn(d.deviceId))
    }));

  const exportDevices = () => [...devices.values()].map((d) => ({ ...d }));

  const getNodeApprovalSecret = (nodeId) => {
    const cleanId = String(nodeId ?? "").trim();
    const d = devices.get(cleanId);
    if (d && !d.revokedAt && typeof d.approvalSecret === "string" && d.approvalSecret) {
      return d.approvalSecret;
    }
    return masterToken;
  };

  return {
    authorizeToken,
    createTicket,
    claimTicket,
    approveTicket,
    rejectTicket,
    readStatusAndConsumeToken,
    revokeDevice,
    listPendingPairs,
    listDevices,
    exportDevices,
    getNodeApprovalSecret
  };
}
