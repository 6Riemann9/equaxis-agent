import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveEquaxisHomeDir } from "#protocol/equaxis-paths";
import { withFileLeaseSync } from "#protocol/file-lease";
import {
  DEFAULT_OPAQUE_APPROVAL_TTL_MS,
  OPAQUE_ACTION_TOKEN_PREFIX,
  isSupportedChannelId,
  isValidChannelApprovalDecision,
  isValidOpaqueActionToken
} from "#protocol/channel-gateway";
import { atomicWriteText } from "./security-utils.mjs";

const RETAIN_EXPIRED_MS = 24 * 60 * 60 * 1000;
const MAX_STORED_TOKENS = 1000;

export function resolveOpaqueApprovalTokensPath({ homeDir, env = process.env, platform = process.platform } = {}) {
  return path.join(resolveEquaxisHomeDir(homeDir, env, platform), "hub", "approval-tokens.json");
}

function sha256Hex(raw) {
  return crypto.createHash("sha256").update(String(raw), "utf8").digest("hex");
}

function timingSafeTextEqual(a, b) {
  const bufA = Buffer.from(String(a ?? ""), "utf8");
  const bufB = Buffer.from(String(b ?? ""), "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function readTokenStoreRaw(filePath) {
  if (!fs.existsSync(filePath)) return { schemaVersion: 1, tokens: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const tokens = Array.isArray(parsed?.tokens) ? parsed.tokens : [];
    return { schemaVersion: 1, tokens };
  } catch {
    // catch-ok: corrupted approval token store safely resets to empty closed state
    return { schemaVersion: 1, tokens: [] };
  }
}

function writeTokenStoreRaw(filePath, tokens, nowMs) {
  const cutoff = nowMs - RETAIN_EXPIRED_MS;
  const pruned = tokens
    .filter((entry) => {
      const exp = Date.parse(entry?.expiresAt ?? "");
      return Number.isFinite(exp) && exp >= cutoff;
    })
    .slice(-MAX_STORED_TOKENS);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  atomicWriteText(filePath, `${JSON.stringify({ schemaVersion: 1, tokens: pruned }, null, 2)}\n`, {
    mode: 0o600
  });
}

function leasePathFor(filePath) {
  return `${filePath}.lock`;
}

/**
 * 签发短期、一次性不透明审批凭据 `ap:<12B base64url>`（仅 19 字节，兼容 Telegram 64B 上限与飞书卡片）。
 * 磁盘仅持久化 `sha256(token)`，不落明文凭据；Hub 重启后未过期凭据依然有效。
 */
export function issueOpaqueApprovalToken({
  approvalId,
  sessionId,
  nodeId = "primary",
  decision,
  allowedActorId,
  channel,
  ttlMs = DEFAULT_OPAQUE_APPROVAL_TTL_MS,
  nowMs = Date.now(),
  homeDir,
  filePath
}) {
  const cleanApprovalId = String(approvalId ?? "").trim();
  const cleanSessionId = String(sessionId ?? "").trim();
  const cleanActorId = String(allowedActorId ?? "").trim();
  const cleanChannel = String(channel ?? "").trim().toLowerCase();
  const cleanDecision = String(decision ?? "").trim();

  if (!cleanApprovalId || !cleanSessionId || !cleanActorId) {
    throw new Error("approvalId, sessionId, and allowedActorId are required");
  }
  if (!isSupportedChannelId(cleanChannel)) {
    throw new Error(`Unsupported channel: ${cleanChannel}`);
  }
  if (!isValidChannelApprovalDecision(cleanDecision)) {
    throw new Error(`Invalid decision: ${cleanDecision}`);
  }
  const safeTtlMs = Math.max(5_000, Math.min(Number(ttlMs) || DEFAULT_OPAQUE_APPROVAL_TTL_MS, 24 * 3600 * 1000));

  const targetPath = filePath ? path.resolve(filePath) : resolveOpaqueApprovalTokensPath({ homeDir });
  const token = `${OPAQUE_ACTION_TOKEN_PREFIX}${crypto.randomBytes(12).toString("base64url")}`;
  const tokenHash = sha256Hex(token);
  const createdAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + safeTtlMs).toISOString();

  const record = {
    tokenHash,
    approvalId: cleanApprovalId,
    sessionId: cleanSessionId,
    nodeId: String(nodeId || "primary").trim(),
    decision: cleanDecision,
    allowedActorId: cleanActorId,
    channel: cleanChannel,
    createdAt,
    expiresAt,
    consumedAt: null,
    consumedBy: null,
    consumedChannel: null
  };

  withFileLeaseSync(leasePathFor(targetPath), () => {
    const store = readTokenStoreRaw(targetPath);
    store.tokens.push(record);
    writeTokenStoreRaw(targetPath, store.tokens, nowMs);
  });

  return {
    token,
    bytes: Buffer.byteLength(token, "utf8"),
    approvalId: cleanApprovalId,
    sessionId: cleanSessionId,
    decision: cleanDecision,
    expiresAt
  };
}

/**
 * 原子 CAS 消费不透明审批凭据：
 * 校验格式、存在性、渠道一致性、发送者白名单、TTL，并跨同一 `(sessionId, approvalId)` 所有兄弟凭据执行原子互斥消费，
 * 防止多端（飞书 + 手机 + 桌面）并发重复点击导致状态漂移或重复审批。
 */
export function consumeOpaqueApprovalToken({
  token,
  actorId,
  channel,
  nowMs = Date.now(),
  homeDir,
  filePath
}) {
  if (!isValidOpaqueActionToken(token)) {
    return { ok: false, reason: "invalid_token_format" };
  }
  const cleanActorId = String(actorId ?? "").trim();
  const cleanChannel = String(channel ?? "").trim().toLowerCase();
  if (!cleanActorId) return { ok: false, reason: "missing_actor" };
  if (!isSupportedChannelId(cleanChannel)) return { ok: false, reason: "invalid_channel" };

  const targetPath = filePath ? path.resolve(filePath) : resolveOpaqueApprovalTokensPath({ homeDir });
  const hash = sha256Hex(token.trim());

  return withFileLeaseSync(leasePathFor(targetPath), () => {
    const store = readTokenStoreRaw(targetPath);
    const entry = store.tokens.find((item) => item?.tokenHash === hash);
    if (!entry) {
      return { ok: false, reason: "token_not_found" };
    }
    if (entry.channel !== cleanChannel) {
      return { ok: false, reason: "channel_mismatch" };
    }
    if (!timingSafeTextEqual(entry.allowedActorId, cleanActorId)) {
      return { ok: false, reason: "actor_unauthorized" };
    }

    // 任意同 approvalId + sessionId 的兄弟凭据已被消费，则原子拒绝（多端并发 CAS 互斥）
    const existingConsumed = store.tokens.find(
      (item) =>
        item &&
        item.approvalId === entry.approvalId &&
        item.sessionId === entry.sessionId &&
        Boolean(item.consumedAt)
    );
    if (existingConsumed) {
      return {
        ok: false,
        reason: "already_consumed",
        approvalId: entry.approvalId,
        sessionId: entry.sessionId,
        consumedAt: existingConsumed.consumedAt,
        consumedBy: existingConsumed.consumedBy,
        consumedChannel: existingConsumed.consumedChannel
      };
    }

    const expMs = Date.parse(entry.expiresAt);
    if (!Number.isFinite(expMs) || expMs <= nowMs) {
      return { ok: false, reason: "token_expired", approvalId: entry.approvalId, sessionId: entry.sessionId };
    }

    const consumedAt = new Date(nowMs).toISOString();
    for (const item of store.tokens) {
      if (item && item.approvalId === entry.approvalId && item.sessionId === entry.sessionId) {
        item.consumedAt = consumedAt;
        item.consumedBy = cleanActorId;
        item.consumedChannel = cleanChannel;
      }
    }
    writeTokenStoreRaw(targetPath, store.tokens, nowMs);

    return {
      ok: true,
      approvalId: entry.approvalId,
      sessionId: entry.sessionId,
      nodeId: entry.nodeId,
      decision: entry.decision,
      channel: entry.channel,
      actorId: cleanActorId,
      consumedAt
    };
  });
}

/**
 * 当审批在桌面端或移动端经 `/approvals/resolve` 已被裁决时，同步令对应 IM 不透明令牌失效，
 * 确保后续点击旧卡片按钮返回 `already_consumed` 并刷新卡片状态。
 */
export function markApprovalResolvedExternally({
  approvalId,
  sessionId,
  actorId = "hub",
  channel = "desktop",
  nowMs = Date.now(),
  homeDir,
  filePath
}) {
  const cleanApprovalId = String(approvalId ?? "").trim();
  const cleanSessionId = String(sessionId ?? "").trim();
  if (!cleanApprovalId || !cleanSessionId) return { updated: 0 };

  const targetPath = filePath ? path.resolve(filePath) : resolveOpaqueApprovalTokensPath({ homeDir });
  if (!fs.existsSync(targetPath)) return { updated: 0 };

  return withFileLeaseSync(leasePathFor(targetPath), () => {
    const store = readTokenStoreRaw(targetPath);
    const consumedAt = new Date(nowMs).toISOString();
    let updated = 0;
    for (const item of store.tokens) {
      if (
        item &&
        item.approvalId === cleanApprovalId &&
        item.sessionId === cleanSessionId &&
        !item.consumedAt
      ) {
        item.consumedAt = consumedAt;
        item.consumedBy = String(actorId || "hub");
        item.consumedChannel = String(channel || "desktop");
        updated += 1;
      }
    }
    if (updated > 0) {
      writeTokenStoreRaw(targetPath, store.tokens, nowMs);
    }
    return { updated };
  });
}
