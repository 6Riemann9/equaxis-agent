import { createHubError, sanitizeIdentifier, scrubValueSecrets } from "./security-utils.mjs";

export const VALID_SUBSCRIBER_CLIENT_TYPES = Object.freeze(["desktop", "cli", "companion"]);
export const VALID_SUBSCRIBER_ROLES = Object.freeze(["writer", "spectator"]);
export const DEFAULT_WRITE_LOCK_LEASE_MS = 5 * 60 * 1000;
export const MAX_WRITE_LOCK_LEASE_MS = 7 * 24 * 60 * 60 * 1000;

const CLIENT_TYPE_SET = new Set(VALID_SUBSCRIBER_CLIENT_TYPES);
const ROLE_SET = new Set(VALID_SUBSCRIBER_ROLES);
const EMPTY_LOCK = Object.freeze({ locked: false, holder: null, lockEpoch: 0, seq: 0, expiresAt: null, leaseMs: null });

function normalizeEnum(raw, allowedSet, validList, label, fallback) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const val = sanitizeIdentifier(raw).toLowerCase();
  if (!allowedSet.has(val)) {
    throw createHubError(`Invalid ${label} "${String(raw)}" (expected ${validList.join(" | ")})`, "EINVAL", { statusCode: 400 });
  }
  return val;
}

function normalizeLeaseMs(raw, fallback = DEFAULT_WRITE_LOCK_LEASE_MS) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 1 || num > MAX_WRITE_LOCK_LEASE_MS) {
    throw createHubError(`Invalid leaseMs "${String(raw)}" (must be 1..${MAX_WRITE_LOCK_LEASE_MS})`, "EINVAL", { statusCode: 400 });
  }
  return Math.floor(num);
}

function normalizeExpectedEpoch(raw) {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 0) {
    throw createHubError("expectedLockEpoch must be a non-negative integer", "EINVAL", { statusCode: 400 });
  }
  return num;
}

function requireSafeId(raw, field) {
  const val = sanitizeIdentifier(raw);
  if (!val) throw createHubError(`${field} is required`, "EINVAL", { statusCode: 400 });
  return val;
}

/**
 * 从请求头 `X-Equaxis-Client-Id` 与 JSON 请求体提取并核对 `clientId`。
 * 二者均存在且不一致时拒绝请求；均省略则返回空串以保持单端兼容。
 */
export function resolveRequestClientId(headers = {}, body = {}) {
  const rawHeader = headers["x-equaxis-client-id"];
  if (rawHeader !== undefined && typeof rawHeader !== "string") {
    throw createHubError("Invalid X-Equaxis-Client-Id header", "EINVAL", { statusCode: 400 });
  }
  const headerId = rawHeader ? sanitizeIdentifier(rawHeader) : "";
  const bodyId = body && typeof body === "object" && body.clientId !== undefined ? sanitizeIdentifier(body.clientId) : "";
  if (headerId && bodyId && headerId !== bodyId) {
    throw createHubError("X-Equaxis-Client-Id header does not match body clientId", "CLIENT_ID_MISMATCH", { statusCode: 400 });
  }
  return headerId || bodyId;
}

/**
 * 创建按会话隔离的多订阅方名册与唯一写锁仲裁器。
 * 写锁申请/释放/移交统一向 EventCursorRingBuffer 写入有序 `session.lock_transferred` 事件。
 */
export function createSessionSubscriberLockManager({
  eventBuffer,
  now = Date.now,
  defaultLeaseMs = DEFAULT_WRITE_LOCK_LEASE_MS,
  token = ""
} = {}) {
  const sessions = new Map();
  const latestCursor = () => eventBuffer?.getLatestCursor?.() ?? 0;

  const getState = (sessionId) => {
    let st = sessions.get(sessionId);
    if (!st) {
      st = { sessionId, subscribers: new Map(), lock: null, lockEpoch: 0, seq: 0 };
      sessions.set(sessionId, st);
    }
    return st;
  };

  const snapHolder = (lock, lockEpoch) =>
    lock
      ? {
          clientId: lock.clientId, clientType: lock.clientType, role: "writer", lockEpoch,
          acquiredAt: lock.acquiredAt, updatedAt: lock.updatedAt, expiresAt: lock.expiresAt, leaseMs: lock.leaseMs
        }
      : null;

  const snapLock = (st) => ({
    locked: Boolean(st.lock),
    holder: snapHolder(st.lock, st.lockEpoch),
    lockEpoch: st.lockEpoch,
    seq: st.seq,
    expiresAt: st.lock?.expiresAt ?? null,
    leaseMs: st.lock?.leaseMs ?? null
  });

  const snapSubscribers = (st) =>
    [...st.subscribers.values()].map((sub) => {
      const isWriter = Boolean(st.lock && st.lock.clientId === sub.clientId);
      return {
        clientId: sub.clientId, clientType: sub.clientType, ...(sub.label ? { label: sub.label } : {}),
        role: isWriter ? "writer" : "spectator", lockEpoch: isWriter ? st.lockEpoch : 0,
        subscribedAt: sub.subscribedAt, lastSeenAt: sub.lastSeenAt
      };
    });

  const syncRoles = (st) => {
    const activeId = st.lock?.clientId ?? null;
    for (const sub of st.subscribers.values()) sub.role = activeId && sub.clientId === activeId ? "writer" : "spectator";
  };

  const emitLockEvent = (st, payload) =>
    eventBuffer
      ? eventBuffer.push({ sessionId: st.sessionId, type: "session.lock_transferred", seq: st.seq, lockEpoch: st.lockEpoch, ...payload })
      : null;

  const expireIfNeeded = (st) => {
    if (!st?.lock || now() < st.lock.expiresAtMs) return false;
    const prev = snapHolder(st.lock, st.lockEpoch);
    st.lock = null;
    st.seq += 1;
    syncRoles(st);
    emitLockEvent(st, {
      action: "expired", previousLockEpoch: st.lockEpoch,
      fromClientId: prev.clientId, fromClientType: prev.clientType, toClientId: null, toClientType: null,
      holder: null, previousHolder: prev, reason: "lease_expired"
    });
    return true;
  };

  const lockHeldError = (st, message) => {
    const holder = snapHolder(st.lock, st.lockEpoch);
    return createHubError(message, "WRITE_LOCK_HELD", {
      statusCode: 409, sessionId: st.sessionId, holder, holderClientId: holder.clientId,
      holderClientType: holder.clientType, lockEpoch: st.lockEpoch, seq: st.seq
    });
  };

  const checkEpoch = (st, expected) => {
    if (expected !== undefined && expected !== st.lockEpoch) {
      throw createHubError(`LOCK_EPOCH_CONFLICT: expected lockEpoch=${expected}, actual=${st.lockEpoch}`, "LOCK_EPOCH_CONFLICT", {
        statusCode: 409, sessionId: st.sessionId, expectedLockEpoch: expected, lockEpoch: st.lockEpoch,
        holder: snapHolder(st.lock, st.lockEpoch), seq: st.seq
      });
    }
  };

  const upsertSub = (st, clientId, clientType, label, nowIso) => {
    const existing = st.subscribers.get(clientId);
    if (existing) {
      existing.clientType = clientType ?? existing.clientType;
      if (label !== undefined) existing.label = label;
      existing.lastSeenAt = nowIso;
      return existing;
    }
    const created = { clientId, clientType: clientType ?? "cli", ...(label ? { label } : {}), role: "spectator", subscribedAt: nowIso, lastSeenAt: nowIso };
    st.subscribers.set(clientId, created);
    return created;
  };

  const buildResult = (st, extra = {}) => ({
    ok: true, sessionId: st.sessionId, lockEpoch: st.lockEpoch, seq: st.seq,
    holder: snapHolder(st.lock, st.lockEpoch), writeLock: snapLock(st),
    subscribers: snapSubscribers(st), latestCursor: latestCursor(), ...extra
  });

  const emptyResult = (sessionId, extra = {}) => ({
    ok: true, sessionId, lockEpoch: 0, seq: 0, holder: null, writeLock: { ...EMPTY_LOCK },
    subscribers: [], latestCursor: latestCursor(), ...extra
  });

  function acquireOrTransferLock(st, { action, clientId, clientType, label, leaseMs, reason }) {
    const nowMs = now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + leaseMs).toISOString();
    upsertSub(st, clientId, clientType, label, nowIso);
    if (st.lock && st.lock.clientId === clientId) {
      Object.assign(st.lock, { clientType, leaseMs, updatedAt: nowIso, expiresAt, expiresAtMs: nowMs + leaseMs });
      syncRoles(st);
      const holder = snapHolder(st.lock, st.lockEpoch);
      return { renewed: true, previousHolder: holder, previousLockEpoch: st.lockEpoch };
    }
    const prev = snapHolder(st.lock, st.lockEpoch);
    const previousLockEpoch = st.lockEpoch;
    st.lockEpoch += 1;
    st.seq += 1;
    st.lock = { clientId, clientType, leaseMs, acquiredAt: nowIso, updatedAt: nowIso, expiresAt, expiresAtMs: nowMs + leaseMs };
    syncRoles(st);
    emitLockEvent(st, {
      action, previousLockEpoch, fromClientId: prev?.clientId ?? null, fromClientType: prev?.clientType ?? null,
      toClientId: clientId, toClientType: clientType, holder: snapHolder(st.lock, st.lockEpoch),
      previousHolder: prev, expiresAt, leaseMs, ...(reason ? { reason } : {})
    });
    return { renewed: false, previousHolder: prev, previousLockEpoch };
  }

  function claimWriteLock(params = {}) {
    const sessionId = requireSafeId(params.sessionId, "sessionId");
    const clientId = requireSafeId(params.clientId, "clientId");
    const st = getState(sessionId);
    expireIfNeeded(st);
    const clientType = normalizeEnum(params.clientType, CLIENT_TYPE_SET, VALID_SUBSCRIBER_CLIENT_TYPES, "clientType", st.subscribers.get(clientId)?.clientType ?? "cli");
    const label = params.label !== undefined ? sanitizeIdentifier(params.label) : undefined;
    const leaseMs = normalizeLeaseMs(params.leaseMs, defaultLeaseMs);
    checkEpoch(st, normalizeExpectedEpoch(params.expectedLockEpoch ?? params.expectedEpoch));
    if (st.lock && st.lock.clientId !== clientId) {
      throw lockHeldError(st, `Write lock for session "${sessionId}" is held by "${st.lock.clientId}" (lockEpoch=${st.lockEpoch})`);
    }
    const { renewed } = acquireOrTransferLock(st, { action: "claim", clientId, clientType, label, leaseMs });
    const subscriber = snapSubscribers(st).find((s) => s.clientId === clientId);
    return buildResult(st, { claimed: true, renewed, clientId, clientType, role: "writer", subscriber });
  }

  function clearWriteLockInternal(st, rawReason = "session_stopped") {
    if (!st?.lock) return buildResult(st, { released: false, alreadyUnlocked: true, previousHolder: null });
    const prev = snapHolder(st.lock, st.lockEpoch);
    st.lock = null;
    st.seq += 1;
    syncRoles(st);
    const reason = rawReason ? scrubValueSecrets(sanitizeIdentifier(rawReason), token) : undefined;
    emitLockEvent(st, {
      action: "release",
      fromClientId: prev.clientId,
      fromClientType: prev.clientType,
      toClientId: null,
      toClientType: null,
      holder: null,
      previousHolder: prev,
      ...(reason ? { reason } : {})
    });
    return buildResult(st, { released: true, previousHolder: prev });
  }

  function releaseWriteLock(params = {}) {
    const sessionId = requireSafeId(params.sessionId, "sessionId");
    const clientId = requireSafeId(params.clientId, "clientId");
    const st = getState(sessionId);
    expireIfNeeded(st);
    checkEpoch(st, normalizeExpectedEpoch(params.expectedLockEpoch ?? params.expectedEpoch));
    if (!st.lock) return buildResult(st, { released: false, alreadyUnlocked: true, previousHolder: null });
    if (st.lock.clientId !== clientId) {
      throw lockHeldError(st, `Cannot release write lock for session "${sessionId}": held by "${st.lock.clientId}"`);
    }
    return clearWriteLockInternal(st, params.reason);
  }

  function handoverWriteLock(params = {}) {
    const sessionId = requireSafeId(params.sessionId, "sessionId");
    const toClientId = requireSafeId(params.toClientId ?? params.targetClientId ?? params.nextClientId ?? params.clientId, "toClientId");
    const st = getState(sessionId);
    expireIfNeeded(st);
    const expectedEpoch = normalizeExpectedEpoch(params.expectedLockEpoch ?? params.expectedEpoch);
    checkEpoch(st, expectedEpoch);
    const fromClientId = params.fromClientId !== undefined ? sanitizeIdentifier(params.fromClientId) : "";
    if (st.lock && st.lock.clientId !== toClientId) {
      if (fromClientId && st.lock.clientId !== fromClientId) {
        throw lockHeldError(st, `Write lock for session "${sessionId}" is held by "${st.lock.clientId}", not "${fromClientId}"`);
      }
      const hasMatchingFrom = Boolean(fromClientId && st.lock.clientId === fromClientId);
      const hasMatchingEpoch = expectedEpoch !== undefined && expectedEpoch === st.lockEpoch;
      if (!hasMatchingFrom && !hasMatchingEpoch) {
        throw lockHeldError(
          st,
          `Handover requires matching fromClientId or expectedLockEpoch while write lock for session "${sessionId}" is held by "${st.lock.clientId}"`
        );
      }
    }
    const toClientType = normalizeEnum(params.toClientType ?? params.clientType, CLIENT_TYPE_SET, VALID_SUBSCRIBER_CLIENT_TYPES, "clientType", st.subscribers.get(toClientId)?.clientType ?? "cli");
    const label = params.label !== undefined ? sanitizeIdentifier(params.label) : undefined;
    const leaseMs = normalizeLeaseMs(params.leaseMs, defaultLeaseMs);
    const reason = params.reason ? scrubValueSecrets(sanitizeIdentifier(params.reason), token) : undefined;
    const { renewed, previousHolder, previousLockEpoch } = acquireOrTransferLock(st, {
      action: "handover", clientId: toClientId, clientType: toClientType, label, leaseMs, reason
    });
    return buildResult(st, {
      transferred: !renewed, renewed,
      fromClientId: previousHolder?.clientId ?? null, fromClientType: previousHolder?.clientType ?? null,
      toClientId, toClientType, previousLockEpoch, previousHolder
    });
  }

  function subscribe(params = {}) {
    const sessionId = requireSafeId(params.sessionId, "sessionId");
    const clientId = requireSafeId(params.clientId, "clientId");
    const st = getState(sessionId);
    expireIfNeeded(st);
    const clientType = normalizeEnum(params.clientType, CLIENT_TYPE_SET, VALID_SUBSCRIBER_CLIENT_TYPES, "clientType", st.subscribers.get(clientId)?.clientType ?? "cli");
    const explicitRole = params.role !== undefined && params.role !== null && params.role !== "";
    const fallbackRole = st.lock?.clientId === clientId ? "writer" : "spectator";
    const requestedRole = normalizeEnum(params.role, ROLE_SET, VALID_SUBSCRIBER_ROLES, "role", fallbackRole);
    const label = params.label !== undefined ? sanitizeIdentifier(params.label) : undefined;
    if (requestedRole === "writer") {
      return claimWriteLock({
        sessionId, clientId, clientType, label, leaseMs: params.leaseMs,
        expectedLockEpoch: params.expectedLockEpoch ?? params.expectedEpoch
      });
    }
    if (explicitRole && st.lock?.clientId === clientId) {
      releaseWriteLock({ sessionId, clientId, reason: "downgraded_to_spectator" });
    }
    upsertSub(st, clientId, clientType, label, new Date(now()).toISOString());
    syncRoles(st);
    return buildResult(st, { subscriber: snapSubscribers(st).find((s) => s.clientId === clientId) });
  }

  function unsubscribe(params = {}) {
    const sessionId = requireSafeId(params.sessionId, "sessionId");
    const clientId = requireSafeId(params.clientId, "clientId");
    const st = sessions.get(sessionId);
    if (!st) return emptyResult(sessionId, { unsubscribed: false, releasedLock: false, clientId });
    expireIfNeeded(st);
    let releasedLock = false;
    if (st.lock?.clientId === clientId && params.releaseLock !== false) {
      releaseWriteLock({ sessionId, clientId, reason: "subscriber_unsubscribed" });
      releasedLock = true;
    }
    const unsubscribed = st.subscribers.delete(clientId);
    return buildResult(st, { unsubscribed, releasedLock, clientId });
  }

  function listSubscribers(rawSessionId = "") {
    if (rawSessionId !== undefined && rawSessionId !== null && String(rawSessionId).trim() !== "") {
      const sessionId = requireSafeId(rawSessionId, "sessionId");
      const st = sessions.get(sessionId);
      if (!st) return emptyResult(sessionId);
      expireIfNeeded(st);
      return buildResult(st);
    }
    const sessionList = [];
    const subscribers = [];
    for (const st of sessions.values()) {
      expireIfNeeded(st);
      const subs = snapSubscribers(st);
      sessionList.push({ sessionId: st.sessionId, subscriberCount: subs.length, subscribers: subs, writeLock: snapLock(st), lockEpoch: st.lockEpoch, seq: st.seq });
      for (const s of subs) subscribers.push({ sessionId: st.sessionId, ...s });
    }
    return { ok: true, sessions: sessionList, subscribers, latestCursor: latestCursor() };
  }

  function assertWriteAllowed(rawSessionId, rawClientId, opts = {}) {
    const sessionId = sanitizeIdentifier(rawSessionId);
    const clientId = sanitizeIdentifier(rawClientId);
    if (!sessionId) return { allowed: true };
    const st = sessions.get(sessionId);
    if (!st) {
      return clientId
        ? { allowed: true, unlocked: true, lockEpoch: 0 }
        : { allowed: true, legacyBypass: true, unlocked: true, lockEpoch: 0 };
    }
    expireIfNeeded(st);
    checkEpoch(st, normalizeExpectedEpoch(opts?.expectedLockEpoch ?? opts?.lockEpoch));
    if (!clientId) {
      // 存在活跃写锁时严禁匿名 clientId 走 legacyBypass 绕过写锁拦截
      if (st.lock) {
        throw lockHeldError(st, `Write lock for session "${sessionId}" is held by "${st.lock.clientId}" (lockEpoch=${st.lockEpoch})`);
      }
      return { allowed: true, legacyBypass: true, unlocked: true, lockEpoch: st.lockEpoch };
    }
    if (!st.lock) return { allowed: true, unlocked: true, lockEpoch: st.lockEpoch };
    if (st.lock.clientId === clientId) {
      const sub = st.subscribers.get(clientId);
      if (sub) sub.lastSeenAt = new Date(now()).toISOString();
      return { allowed: true, holder: snapHolder(st.lock, st.lockEpoch), lockEpoch: st.lockEpoch };
    }
    throw lockHeldError(st, `Write lock for session "${sessionId}" is held by "${st.lock.clientId}" (lockEpoch=${st.lockEpoch})`);
  }

  function clearSessionLock(rawSessionId) {
    const sessionId = sanitizeIdentifier(rawSessionId);
    const st = sessionId ? sessions.get(sessionId) : null;
    if (!st?.lock) return false;
    clearWriteLockInternal(st, "session_stopped");
    return true;
  }

  return {
    listSubscribers, subscribe, unsubscribe,
    claimWriteLock, releaseWriteLock, handoverWriteLock,
    assertWriteAllowed, clearSessionLock
  };
}
