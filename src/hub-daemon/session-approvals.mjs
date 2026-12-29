import path from "node:path";
import {
  SAFE_SSH_HOST_RE,
  VALID_EXECUTION_ENVS,
  VALID_PERMISSION_MODES,
  createHubError,
  normalizeFsPathForCompare,
  nowIso,
  sanitizeIdentifier,
  scrubValueSecrets
} from "./security-utils.mjs";
import { markApprovalResolvedExternally } from "./opaque-approval-tokens.mjs";

export function extractBackendPid(backend) {
  if (!backend) return null;
  const direct = Number(backend.pid ?? backend.process?.pid ?? backend.getPid?.() ?? 0);
  return Number.isInteger(direct) && direct > 1 && direct !== process.pid ? direct : null;
}

export function isBackendAlive(entry) {
  if (!entry || entry.stopping) return false;
  if (typeof entry.backend?.isAlive === "function") {
    return Boolean(entry.backend.isAlive());
  }
  return entry.status !== "stopped" && entry.status !== "exited";
}

export function normalizePermissionMode(rawMode, fallback, isSandboxed) {
  if (rawMode === undefined || rawMode === null || rawMode === "") return fallback;
  const mode = String(rawMode).trim();
  if (!VALID_PERMISSION_MODES.has(mode)) {
    throw createHubError(`Invalid permissionMode "${mode}"`, "EINVAL", {
      statusCode: 400,
      publicMessage: `Invalid permissionMode "${mode}"`
    });
  }
  if (mode === "bypass" && !isSandboxed()) {
    const forbiddenMsg = "Bypass permission mode is only permitted inside an isolated sandbox";
    throw createHubError(forbiddenMsg, "EFORBIDDENMODE", {
      statusCode: 403,
      publicMessage: forbiddenMsg
    });
  }
  return mode;
}

export function normalizeExecutionEnv(rawEnv, fallback = "local") {
  if (rawEnv === undefined || rawEnv === null || rawEnv === "") return fallback;
  const envKind = String(rawEnv).trim();
  if (!VALID_EXECUTION_ENVS.has(envKind)) {
    throw createHubError(`Invalid executionEnv "${envKind}"`, "EINVAL", { statusCode: 400 });
  }
  return envKind;
}

export function normalizeSshHost(rawHost) {
  if (rawHost === undefined || rawHost === null) return undefined;
  if (typeof rawHost !== "string") {
    throw createHubError("sshHost must be a string", "EINVAL", { statusCode: 400 });
  }
  const trimmed = rawHost.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("-") || trimmed.length > 255 || !SAFE_SSH_HOST_RE.test(trimmed)) {
    throw createHubError(`Invalid sshHost "${trimmed}"`, "EINVAL", { statusCode: 400 });
  }
  return trimmed;
}

export function syncSessionPendingApprovals(entry, storage, token) {
  if (typeof entry.backend?.getPendingApprovals !== "function") return;
  try {
    const list = entry.backend.getPendingApprovals();
    if (!Array.isArray(list)) return;
    for (const item of list) {
      const aid = sanitizeIdentifier(item?.id ?? item?.approvalId);
      if (!aid || entry.pendingApprovals.has(aid)) continue;
      entry.pendingApprovals.set(aid, {
        id: aid,
        toolName: String(item?.toolName ?? "tool"),
        summary: String(item?.summary ?? ""),
        risk: String(item?.risk ?? "high"),
        createdAt: typeof item?.createdAt === "string" && item.createdAt ? item.createdAt : nowIso(),
        status: "pending",
        ...(item?.interactionKind ? { interactionKind: item.interactionKind } : {}),
        ...(item?.dialogMethod ? { dialogMethod: item.dialogMethod } : {}),
        ...(Array.isArray(item?.options) ? { options: item.options } : {}),
        ...(item?.placeholder ? { placeholder: item.placeholder } : {}),
        ...(item?.reason ? { reason: item.reason } : {}),
        ...(item?.timeoutMs !== undefined ? { timeoutMs: item.timeoutMs } : {}),
        ...(item?.isEscalation !== undefined ? { isEscalation: item.isEscalation } : {}),
        ...(item?.rememberForSession !== undefined
          ? { rememberForSession: item.rememberForSession }
          : {})
      });
    }
  } catch (err) {
    storage.appendLog(
      "warn",
      "sync_pending_approvals_failed",
      {
        sessionId: entry.sessionId,
        error: err instanceof Error ? err.message : String(err)
      },
      token
    );
  }
}

export function listManagedApprovalsFromRegistry({
  managedSessions,
  storage,
  token,
  sessionId = "",
  cwd = ""
}) {
  const resolvedCwdKey = cwd ? normalizeFsPathForCompare(cwd) : "";
  const seen = new Set();
  const approvals = [];
  for (const entry of managedSessions.values()) {
    if (sessionId && entry.sessionId !== sessionId) continue;
    if (resolvedCwdKey && normalizeFsPathForCompare(entry.cwd) !== resolvedCwdKey) continue;
    syncSessionPendingApprovals(entry, storage, token);
    for (const item of entry.pendingApprovals.values()) {
      const dedupeKey = `${entry.sessionId}::${item.id}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      approvals.push({
        ...scrubValueSecrets(item, token),
        approvalId: item.id,
        sessionId: entry.sessionId,
        cwd: entry.cwd
      });
    }
  }
  return approvals;
}

export async function resolveManagedApprovalInRegistry({
  managedSessions,
  storage,
  token,
  handleSessionEvent,
  assertWriteLock,
  rawParams = {}
}) {
  const approvalId = sanitizeIdentifier(rawParams.approvalId ?? rawParams.id);
  if (!approvalId) {
    throw createHubError("approvalId is required", "EINVAL", { statusCode: 400 });
  }
  const decision =
    rawParams.decision === "approve" ||
    rawParams.decision === "approve_session" ||
    rawParams.decision === "deny"
      ? rawParams.decision
      : "";
  if (!decision) {
    throw createHubError(
      "decision must be 'approve', 'approve_session' or 'deny'",
      "EINVAL",
      { statusCode: 400 }
    );
  }
  const responseValue =
    typeof rawParams.responseValue === "string" ? rawParams.responseValue : undefined;
  const targetSessionId = sanitizeIdentifier(rawParams.sessionId);
  if (targetSessionId) {
    assertWriteLock?.(targetSessionId, rawParams);
  }
  const candidates = targetSessionId
    ? [managedSessions.get(targetSessionId)].filter(Boolean)
    : [...managedSessions.values()];

  let blockedLockErr = null;
  for (const entry of candidates) {
    syncSessionPendingApprovals(entry, storage, token);
    const hadPending = entry.pendingApprovals.has(approvalId);
    if (!targetSessionId) {
      if (hadPending) {
        assertWriteLock?.(entry.sessionId, rawParams);
      } else if (typeof assertWriteLock === "function") {
        try {
          assertWriteLock(entry.sessionId, rawParams);
        } catch (err) {
          blockedLockErr = blockedLockErr ?? err;
          continue;
        }
      }
    }
    let handled = false;
    try {
      if (typeof entry.backend?.resolveApprovalDialog === "function") {
        handled = Boolean(
          await entry.backend.resolveApprovalDialog(approvalId, decision, responseValue)
        );
      } else if (typeof entry.backend?.resolveApproval === "function") {
        handled = Boolean(await entry.backend.resolveApproval(approvalId, decision, responseValue));
      }
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err ?? "");
      const safeMsg = rawMsg.trim().slice(0, 320) || "Failed to process managed session approval";
      throw createHubError(safeMsg, "EAPPROVALFAILED", {
        statusCode: 500,
        publicMessage: safeMsg
      });
    }

    if (hadPending || handled) {
      const stillPending = entry.pendingApprovals.has(approvalId);
      entry.pendingApprovals.delete(approvalId);
      if (stillPending) {
        handleSessionEvent(entry, {
          sessionId: entry.sessionId,
          type: "approval_resolved",
          id: approvalId,
          decision
        });
      } else if (entry.status !== "stopped" && entry.status !== "exited") {
        entry.status =
          entry.pendingApprovals.size > 0
            ? "waiting_approval"
            : entry.isRunning
              ? "running"
              : "idle";
      }
      try {
        markApprovalResolvedExternally({
          approvalId,
          sessionId: entry.sessionId,
          actorId: String(rawParams.clientId ?? "hub"),
          channel: String(rawParams.clientType ?? "desktop")
        });
      } catch {
        // catch-ok: external opaque token invalidation is best-effort and must not fail Hub approval resolution
      }
      return {
        ok: true,
        resolved: true,
        approvalId,
        sessionId: entry.sessionId,
        decision
      };
    }
  }

  if (blockedLockErr) {
    throw blockedLockErr;
  }

  throw createHubError(`Pending approval not found: ${approvalId}`, "ENOTFOUND", {
    statusCode: 404
  });
}
