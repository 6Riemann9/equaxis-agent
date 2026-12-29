import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { resolvePersonalDataPath } from "#protocol/equaxis-paths";
import { withFileLease } from "#protocol/file-lease";
import {
  computeStandingGrantFingerprint,
  evaluateStandingGrantStatus,
  validateStandingGrantSpec
} from "#protocol/personal-space";

const WINDOWS_RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

function pauseSyncMs(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // bounded retry wait on Windows rename lock
  }
}

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
  try {
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      try {
        fs.renameSync(tmp, filePath);
        return;
      } catch (err) {
        if (!WINDOWS_RETRY_CODES.has(err?.code) || attempt === 6) throw err;
        pauseSyncMs(attempt * 8);
      }
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function resolveStandingGrantsPath({ homeDir, env = process.env, platform = process.platform } = {}) {
  return resolvePersonalDataPath("standing-grants.json", { homeDir, env, platform });
}

function readGrantsUnsafe(filePath) {
  if (!fs.existsSync(filePath)) {
    return { schemaVersion: 1, grants: [] };
  }
  const raw = JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.grants)) {
    throw new Error("Invalid standing grants store format");
  }
  return { schemaVersion: 1, grants: raw.grants };
}

/**
 * 为单条已显式审批的定时任务或 Watcher 签发最小权限常驻授权（Standing Grant）。
 * 自动计算基于任务内容、工具集、数据源与工作目录的 SHA-256 指纹；后续任一变更即失效重签。
 */
export async function grantStandingAuthority(
  { homeDir, env = process.env, platform = process.platform, now = new Date() } = {},
  input
) {
  const fingerprint = computeStandingGrantFingerprint({
    taskId: input?.taskId,
    scope: input?.scope,
    cwd: input?.cwd,
    prompt: input?.prompt,
    allowedTools: input?.allowedTools,
    dataSources: input?.dataSources
  });
  const check = validateStandingGrantSpec({ ...input, fingerprint });
  if (!check.ok) {
    throw new Error(check.error);
  }
  const nowDate = now instanceof Date ? now : new Date(now);
  if (Date.parse(check.value.expiresAt) <= nowDate.getTime()) {
    throw new Error("Standing grant expiresAt must be in the future");
  }

  const filePath = resolveStandingGrantsPath({ homeDir, env, platform });
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  return withFileLease(`${filePath}.lock`, () => {
    const store = readGrantsUnsafe(filePath);
    const nowIso = nowDate.toISOString();
    // 同一 taskId 新签发时自动吊销旧授权，保证单任务仅存在一条有效授权
    for (const existing of store.grants) {
      if (existing.taskId === check.value.taskId && !existing.revokedAt) {
        existing.revokedAt = nowIso;
        existing.revokeReason = "superseded";
      }
    }
    const grant = {
      id: `grant-${randomUUID()}`,
      ...check.value,
      grantedAt: nowIso,
      revokedAt: null,
      revokeReason: null
    };
    store.grants.push(grant);
    atomicWriteJson(filePath, store);
    return grant;
  });
}

/** 列出常驻授权记录。 */
export function listStandingGrants(
  { homeDir, env = process.env, platform = process.platform } = {},
  { includeRevoked = false } = {}
) {
  const filePath = resolveStandingGrantsPath({ homeDir, env, platform });
  const store = readGrantsUnsafe(filePath);
  return includeRevoked ? store.grants.slice() : store.grants.filter((g) => !g.revokedAt);
}

/** 核验单条任务在当前内容/工具/数据源指纹与累计花费下是否持有有效 Standing Grant。 */
export function checkStandingGrant(
  { homeDir, env = process.env, platform = process.platform, now = new Date() } = {},
  { taskId, currentSpec, spentTotalUsd = 0 } = {}
) {
  const grants = listStandingGrants({ homeDir, env, platform }, { includeRevoked: false });
  const grant = grants.find((g) => g.taskId === taskId);
  if (!grant) {
    return { active: false, reason: "missing_grant", grant: null };
  }
  const expectedFingerprint = currentSpec
    ? computeStandingGrantFingerprint({ taskId, ...currentSpec })
    : undefined;
  const verdict = evaluateStandingGrantStatus(grant, { expectedFingerprint, spentTotalUsd, now });
  return { ...verdict, grant };
}

/** 一键吊销常驻授权（支持按 grant id 或 taskId 吊销）。 */
export async function revokeStandingGrant(
  { homeDir, env = process.env, platform = process.platform, now = new Date() } = {},
  { id, taskId, reason = "manual_revoke" } = {}
) {
  const filePath = resolveStandingGrantsPath({ homeDir, env, platform });
  if (!fs.existsSync(filePath)) return { revoked: 0 };
  const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();
  return withFileLease(`${filePath}.lock`, () => {
    const store = readGrantsUnsafe(filePath);
    let revoked = 0;
    for (const grant of store.grants) {
      if (grant.revokedAt) continue;
      if ((id && grant.id === id) || (taskId && grant.taskId === taskId)) {
        grant.revokedAt = nowIso;
        grant.revokeReason = String(reason || "manual_revoke").slice(0, 128);
        revoked += 1;
      }
    }
    if (revoked > 0) atomicWriteJson(filePath, store);
    return { revoked };
  });
}
