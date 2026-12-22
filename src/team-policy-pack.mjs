import crypto from "node:crypto";
import { isPermissionModeAllowed, isValidPermissionMode, resolveAllowedPermissionModes } from "#protocol/permission";
import { stripSourceBodyAndRedact } from "#observability";
import { DEFAULT_EQUAXIS_CONFIG, mergeConfig, migrateEquaxisConfig, validateEquaxisConfig } from "./equaxis-config.mjs";

export const TEAM_POLICY_PACK_SCHEMA_VERSION = 1;

const STRICTNESS_RANKS = {
  "reliability.mode": { off: 0, audit: 1, enforce: 2 },
  "reliability.approval.externalEditPolicy": { auto: 0, prompt: 1, deny: 2 },
  "reliability.promptInjection.mode": { off: 0, audit: 1, warn: 2, quarantine: 3, block: 4 },
  "reliability.promptInjection.minSeverity": { high: 0, medium: 1, low: 2 },
  "sandbox.defaultTier": { host: 0, worktree: 1, "os-sandbox": 2, container: 3, ssh: 4 },
  "sandbox.network.policy": { full: 0, allowlist: 1, loopback: 2, none: 3 },
  "sandbox.escalation.mode": { prompt: 0, deny: 1 },
  "observability.redactionMode": { disabled: 0, preview: 1, full: 2 },
  "desktop.defaultPermissionMode": { zen: 0, bypass: 1, auto: 2, acceptEdits: 3, "": 4, default: 4, dontAsk: 5, plan: 6 }
};

const TRUE_STRICTER_PATHS = [
  "reliability.checkpoints.enabled", "reliability.approval.highRiskBash",
  "reliability.approval.writesOutsideWorkspace", "reliability.approval.sessionFork",
  "reliability.approval.denyRephrase", "reliability.approval.batchPerTurn",
  "reliability.costBrake.enabled", "reliability.commandAllowlist.enabled",
  "reliability.promptInjection.enabled", "sandbox.enabled",
  "subagents.isolation.enabled", "subagents.isolation.scrubEnv",
  "observability.enabled", "observability.persist", "runtime.gates.enabled"
];

const FALSE_STRICTER_PATHS = [
  "sandbox.fallbackAllowed",
  "protocols.lsp.allowCommandOverride", "protocols.dap.allowCommandOverride",
  "sandbox.escalation.rememberApprovedHosts"
];

const MIN_CEILING_PATHS = [
  "reliability.limits.maxToolCallsPerTurn", "reliability.limits.maxHighRiskCallsPerTurn",
  "reliability.limits.maxRepairAttemptsPerError", "reliability.limits.maxRepeatedCalls",
  "reliability.costBrake.maxSessionCostUsd", "reliability.costBrake.warnAtFraction",
  "runtime.gates.maxReliabilityRegression", "runtime.gates.maxUnitCostUsd",
  "runtime.gates.maxLatencyMs", "subagents.maxConcurrent",
  "subagents.budgets.timeoutMs", "subagents.budgets.maxRetries",
  "sandbox.windows.maxProcesses", "sandbox.windows.maxMemoryMb",
  "sandbox.container.memoryMb", "sandbox.container.pidsLimit", "memory.maxStoredMessageChars"
];

const MAX_FLOOR_PATHS = ["runtime.gates.minBenchmarkPassRate", "runtime.gates.minImprovementDelta"];

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** 确定性递归规范化 JSON 序列化（按字典序排序对象键）。 */
export function canonicalizeJson(value, seen = new WeakSet()) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (seen.has(value)) throw new Error("Cannot canonicalize circular structure");
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item) => (item === undefined ? "null" : canonicalizeJson(item, seen))).join(",")}]`;
    }
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJson(value[k], seen)}`).join(",")}}`;
  } finally {
    seen.delete(value);
  }
}

function computePackDigest(pack) {
  const unsigned = { ...pack };
  delete unsigned.signature;
  const canonical = canonicalizeJson(unsigned);
  return crypto.createHash("sha256").update(canonical, "utf8").digest();
}

function validatePackStructure(pack, { requireSignature = true } = {}) {
  if (!isPlainObject(pack)) return { ok: false, reason: "invalid_pack", error: "Team policy pack must be a JSON object" };
  if (pack.schemaVersion !== TEAM_POLICY_PACK_SCHEMA_VERSION) {
    return { ok: false, reason: "invalid_schema_version", error: `Unsupported schemaVersion: ${String(pack.schemaVersion)}` };
  }
  for (const field of ["packId", "teamName", "signerKeyId"]) {
    if (typeof pack[field] !== "string" || !pack[field].trim() || pack[field].includes("\0")) {
      return { ok: false, reason: "missing_required_field", error: `${field} must be a non-empty string` };
    }
  }
  const revValid =
    (Number.isInteger(pack.revision) && pack.revision >= 1) ||
    (typeof pack.revision === "string" && pack.revision.trim().length > 0 && !pack.revision.includes("\0"));
  if (!revValid) return { ok: false, reason: "invalid_revision", error: "revision must be a positive integer or non-empty string" };
  if (typeof pack.issuedAt !== "string" || !Number.isFinite(Date.parse(pack.issuedAt))) {
    return { ok: false, reason: "invalid_issued_at", error: "issuedAt must be a valid ISO timestamp" };
  }
  if (!isPlainObject(pack.policyBaseline)) {
    return { ok: false, reason: "invalid_policy_baseline", error: "policyBaseline must be a JSON object" };
  }
  if (!Array.isArray(pack.hooksAllowlist)) {
    return { ok: false, reason: "invalid_hooks_allowlist", error: "hooksAllowlist must be an array" };
  }
  if (
    !Array.isArray(pack.trustedWorkspaceKeyFingerprints) ||
    pack.trustedWorkspaceKeyFingerprints.some((fp) => typeof fp !== "string" || !fp.trim())
  ) {
    return { ok: false, reason: "invalid_fingerprints", error: "trustedWorkspaceKeyFingerprints must be an array of non-empty strings" };
  }
  if (pack.allowedPermissionModes !== undefined) {
    if (
      !Array.isArray(pack.allowedPermissionModes) ||
      pack.allowedPermissionModes.length === 0 ||
      pack.allowedPermissionModes.some((modeId) => !isValidPermissionMode(modeId))
    ) {
      return {
        ok: false,
        reason: "invalid_allowed_permission_modes",
        error: "allowedPermissionModes must be a non-empty array of valid PermissionMode IDs"
      };
    }
  }
  if (pack.disableZen !== undefined && typeof pack.disableZen !== "boolean") {
    return { ok: false, reason: "invalid_disable_zen", error: "disableZen must be a boolean" };
  }
  if (pack.disableBypass !== undefined && typeof pack.disableBypass !== "boolean") {
    return { ok: false, reason: "invalid_disable_bypass", error: "disableBypass must be a boolean" };
  }
  if (pack.allowedPermissionModes !== undefined || pack.disableZen === true || pack.disableBypass === true) {
    const resolved = resolveAllowedPermissionModes({
      ...(Array.isArray(pack.allowedPermissionModes) ? { allowedPermissionModes: pack.allowedPermissionModes } : {}),
      disableZen: pack.disableZen === true,
      disableBypass: pack.disableBypass === true
    });
    if (resolved.length === 0) {
      return {
        ok: false,
        reason: "invalid_allowed_permission_modes",
        error: "Permission mode constraints leave zero allowed PermissionModes"
      };
    }
  }
  if (requireSignature && (typeof pack.signature !== "string" || !pack.signature.trim())) {
    return { ok: false, reason: "missing_signature", error: "signature is required" };
  }
  return { ok: true };
}

function resolveTrustedPublicKey(trustedSigners, signerKeyId) {
  if (!trustedSigners) return null;
  let entry = null;
  if (trustedSigners instanceof Map) entry = trustedSigners.get(signerKeyId);
  else if (Array.isArray(trustedSigners)) entry = trustedSigners.find((s) => s?.keyId === signerKeyId || s?.signerKeyId === signerKeyId);
  else if (isPlainObject(trustedSigners) && Object.hasOwn(trustedSigners, signerKeyId)) entry = trustedSigners[signerKeyId];
  if (!entry) return null;
  if (isPlainObject(entry) && (entry.revoked === true || entry.enabled === false)) return null;
  const rawKey = isPlainObject(entry) && "publicKey" in entry ? entry.publicKey : entry;
  if (!rawKey) return null;
  try {
    return typeof rawKey === "string" ? crypto.createPublicKey(rawKey) : rawKey;
  } catch {
    // catch-ok: 公钥格式非法时 fail-closed 视为不可信签名者。
    return null;
  }
}

/**
 * 使用 Ed25519 私钥对规范化团队策略包 SHA-256 摘要签名。
 */
export function signTeamPolicyPack(pack, { privateKey, signerKeyId } = {}) {
  if (!isPlainObject(pack)) throw new Error("pack must be a JSON object");
  const candidate = {
    schemaVersion: TEAM_POLICY_PACK_SCHEMA_VERSION,
    ...structuredClone(pack),
    ...(signerKeyId ? { signerKeyId } : {})
  };
  const check = validatePackStructure(candidate, { requireSignature: false });
  if (!check.ok) throw new Error(check.error);
  if (!privateKey) throw new Error("privateKey is required to sign team policy pack");
  const digest = computePackDigest(candidate);
  const keyObj = typeof privateKey === "string" ? crypto.createPrivateKey(privateKey) : privateKey;
  const signature = crypto.sign(null, digest, keyObj).toString("base64");
  return { ...candidate, signature };
}

/**
 * 校验签名团队策略包（篡改、缺钥、非信任签名者或过期均 100% fail-closed 拒绝）。
 */
export function verifyTeamPolicyPack(pack, { trustedSigners, minRevision, now = Date.now() } = {}) {
  const struct = validatePackStructure(pack, { requireSignature: true });
  if (!struct.ok) return { ok: false, valid: false, reason: struct.reason, error: struct.error };

  if (pack.expiresAt !== undefined) {
    const exp = Date.parse(String(pack.expiresAt));
    if (!Number.isFinite(exp) || exp < now) {
      return { ok: false, valid: false, reason: "pack_expired", error: "Team policy pack is expired or has invalid expiresAt" };
    }
  }
  if (minRevision !== undefined) {
    const minRev = Number(minRevision);
    const packRev = Number(pack.revision);
    if (!Number.isFinite(minRev) || !Number.isFinite(packRev) || packRev < minRev) {
      return { ok: false, valid: false, reason: "revision_rollback", error: `Pack revision ${pack.revision} is below minimum ${minRevision}` };
    }
  }

  const pubKey = resolveTrustedPublicKey(trustedSigners, pack.signerKeyId);
  if (!pubKey) {
    return { ok: false, valid: false, reason: "untrusted_signer", error: `Untrusted or missing signer key: ${pack.signerKeyId}` };
  }
  let sigBuf;
  try {
    sigBuf = Buffer.from(pack.signature, "base64");
  } catch {
    // catch-ok: Base64 解码异常按签名格式无效处理，保持 fail-closed。
    return { ok: false, valid: false, reason: "invalid_signature_format", error: "Malformed base64 signature" };
  }
  if (sigBuf.length !== 64) {
    return { ok: false, valid: false, reason: "invalid_signature_format", error: "Ed25519 signature must be 64 bytes" };
  }
  try {
    const digest = computePackDigest(pack);
    const verified = crypto.verify(null, digest, pubKey, sigBuf);
    if (!verified) {
      return { ok: false, valid: false, reason: "signature_mismatch", error: "Ed25519 signature verification failed (tampered payload or wrong key)" };
    }
    return {
      ok: true,
      valid: true,
      packId: pack.packId,
      teamName: pack.teamName,
      revision: pack.revision,
      signerKeyId: pack.signerKeyId,
      payloadSha256: digest.toString("hex")
    };
  } catch (err) {
    return { ok: false, valid: false, reason: "verification_error", error: err instanceof Error ? err.message : String(err) };
  }
}

const getPath = (obj, dotPath) => dotPath.split(".").reduce((acc, k) => (isPlainObject(acc) ? acc[k] : undefined), obj);

function isUnsafePathSegment(key) {
  return !key || key === "__proto__" || key === "constructor" || key === "prototype";
}

function setPath(obj, dotPath, value) {
  const parts = String(dotPath).split(".");
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const part = parts[i];
    if (isUnsafePathSegment(part)) {
      throw new Error(`Unsafe policy path: ${dotPath}`);
    }
    if (!Object.hasOwn(cur, part) || !isPlainObject(cur[part])) {
      cur[part] = {};
    }
    cur = cur[part];
  }
  const leaf = parts[parts.length - 1];
  if (isUnsafePathSegment(leaf)) {
    throw new Error(`Unsafe policy path: ${dotPath}`);
  }
  cur[leaf] = value;
}

function hookEntryKey(entry) {
  if (typeof entry === "string") return `str:${entry.trim()}`;
  if (isPlainObject(entry)) return `obj:${entry.id ?? ""}:${entry.command ?? ""}:${entry.sha256 ?? ""}:${entry.matcher ?? ""}`;
  return `raw:${String(entry)}`;
}

function applyMonotonicBaseline(localMerged, teamBaseline) {
  const effective = structuredClone(localMerged);
  const tightenedFields = [];
  const ignoredLooseningAttempts = [];

  for (const [dotPath, ranks] of Object.entries(STRICTNESS_RANKS)) {
    const localVal = getPath(localMerged, dotPath);
    const teamVal = getPath(teamBaseline, dotPath);
    if (teamVal === undefined || teamVal === "" || !Object.hasOwn(ranks, teamVal)) continue;
    const localRank = ranks[localVal] ?? -1;
    const teamRank = ranks[teamVal];
    if (teamRank > localRank) {
      setPath(effective, dotPath, teamVal);
      tightenedFields.push({ path: dotPath, from: localVal, to: teamVal, source: "team_baseline" });
    } else if (teamRank < localRank) {
      ignoredLooseningAttempts.push({ path: dotPath, attempted: teamVal, kept: localVal, reason: "local_stricter" });
    }
  }

  for (const dotPath of TRUE_STRICTER_PATHS) {
    const localVal = getPath(localMerged, dotPath);
    const teamVal = getPath(teamBaseline, dotPath);
    if (typeof teamVal !== "boolean") continue;
    if (teamVal && localVal === false) {
      setPath(effective, dotPath, true);
      tightenedFields.push({ path: dotPath, from: false, to: true, source: "team_baseline" });
    } else if (!teamVal && localVal === true) {
      ignoredLooseningAttempts.push({ path: dotPath, attempted: false, kept: true, reason: "local_stricter" });
    }
  }

  for (const dotPath of FALSE_STRICTER_PATHS) {
    const localVal = getPath(localMerged, dotPath);
    const teamVal = getPath(teamBaseline, dotPath);
    if (typeof teamVal !== "boolean") continue;
    if (!teamVal && localVal === true) {
      setPath(effective, dotPath, false);
      tightenedFields.push({ path: dotPath, from: true, to: false, source: "team_baseline" });
    } else if (teamVal && localVal === false) {
      ignoredLooseningAttempts.push({ path: dotPath, attempted: true, kept: false, reason: "local_stricter" });
    }
  }

  for (const dotPath of MIN_CEILING_PATHS) {
    const localVal = getPath(localMerged, dotPath);
    const teamVal = getPath(teamBaseline, dotPath);
    if (typeof teamVal !== "number" || !Number.isFinite(teamVal)) continue;
    if (typeof localVal === "number" && teamVal < localVal) {
      setPath(effective, dotPath, teamVal);
      tightenedFields.push({ path: dotPath, from: localVal, to: teamVal, source: "team_baseline" });
    } else if (typeof localVal === "number" && teamVal > localVal) {
      ignoredLooseningAttempts.push({ path: dotPath, attempted: teamVal, kept: localVal, reason: "local_stricter" });
    }
  }

  for (const dotPath of MAX_FLOOR_PATHS) {
    const localVal = getPath(localMerged, dotPath);
    const teamVal = getPath(teamBaseline, dotPath);
    if (typeof teamVal !== "number" || !Number.isFinite(teamVal)) continue;
    if (typeof localVal === "number" && teamVal > localVal) {
      setPath(effective, dotPath, teamVal);
      tightenedFields.push({ path: dotPath, from: localVal, to: teamVal, source: "team_baseline" });
    } else if (typeof localVal === "number" && teamVal < localVal) {
      ignoredLooseningAttempts.push({ path: dotPath, attempted: teamVal, kept: localVal, reason: "local_stricter" });
    }
  }

  for (const unionPath of ["reliability.protectPaths", "extensions.disabled"]) {
    const localArr = getPath(localMerged, unionPath) ?? [];
    const teamArr = getPath(teamBaseline, unionPath);
    if (Array.isArray(teamArr) && teamArr.length > 0) {
      const merged = [...new Set([...localArr, ...teamArr])];
      if (merged.length > localArr.length) tightenedFields.push({ path: unionPath, from: localArr, to: merged, source: "union_protect" });
      setPath(effective, unionPath, merged);
    }
  }
  const disabledSet = new Set(effective.extensions?.disabled ?? []);
  if (Array.isArray(effective.extensions?.enabled) && disabledSet.size > 0) {
    effective.extensions.enabled = effective.extensions.enabled.filter((id) => !disabledSet.has(id));
  }

  for (const allowPath of ["sandbox.network.allowedHosts", "reliability.commandAllowlist.extraCommands", "reliability.approval.externalEditRoots"]) {
    const localArr = getPath(localMerged, allowPath);
    const teamArr = getPath(teamBaseline, allowPath);
    if (!Array.isArray(teamArr) || !Array.isArray(localArr)) continue;
    const teamSet = new Set(teamArr);
    const kept = localArr.filter((x) => teamSet.has(x));
    const dropped = localArr.filter((x) => !teamSet.has(x));
    if (dropped.length > 0) {
      setPath(effective, allowPath, kept);
      tightenedFields.push({ path: allowPath, from: localArr, to: kept, source: "team_allowlist_cap" });
      ignoredLooseningAttempts.push({ path: allowPath, attempted: dropped, kept, reason: "exceeds_team_allowlist" });
    }
  }

  if (effective.reliability?.approval?.externalEditPolicy === "auto" && (effective.reliability.approval.externalEditRoots?.length ?? 0) === 0) {
    effective.reliability.approval.externalEditPolicy = "prompt";
    tightenedFields.push({ path: "reliability.approval.externalEditPolicy", from: "auto", to: "prompt", source: "empty_external_roots_guard" });
  }

  return { effective, tightenedFields, ignoredLooseningAttempts };
}

/**
 * 验签团队策略包并以单调收紧原则合并至本地配置，同时锁定 Hooks 白名单与公钥指纹。
 */
export function loadAndMergeTeamPolicyPack({ pack, trustedSigners, localConfig = {}, minRevision, now, throwOnError = true } = {}) {
  const verification = verifyTeamPolicyPack(pack, { trustedSigners, minRevision, now });
  if (!verification.ok) {
    if (throwOnError !== false) throw new Error(`Team policy pack verification failed (${verification.reason}): ${verification.error}`);
    return { ok: false, rejected: true, verification, effectiveConfig: null, mergeReport: null };
  }

  const rawLocal = isPlainObject(localConfig) ? structuredClone(localConfig) : {};
  const localHooksAllowlist = Array.isArray(rawLocal.hooksAllowlist) ? rawLocal.hooksAllowlist : null;
  const localKeyFingerprints = Array.isArray(rawLocal.trustedWorkspaceKeyFingerprints) ? rawLocal.trustedWorkspaceKeyFingerprints : null;
  delete rawLocal.hooksAllowlist;
  delete rawLocal.trustedWorkspaceKeyFingerprints;

  const localMerged = mergeConfig(DEFAULT_EQUAXIS_CONFIG, migrateEquaxisConfig(rawLocal, "localConfig") ?? {}, "localConfig");
  const { effective, tightenedFields, ignoredLooseningAttempts } = applyMonotonicBaseline(localMerged, pack.policyBaseline);

  const permissionModeConstraints = {
    ...(Array.isArray(pack.allowedPermissionModes)
      ? { allowedPermissionModes: Object.freeze([...new Set(pack.allowedPermissionModes)]) }
      : {}),
    disableZen: pack.disableZen === true,
    disableBypass: pack.disableBypass === true
  };
  const allowedPermissionModes = Object.freeze(resolveAllowedPermissionModes(permissionModeConstraints));
  const rawEffectiveDefault = effective.desktop?.defaultPermissionMode ?? "";
  const effectiveDefaultOrImplicit = rawEffectiveDefault || "default";
  if (!isPermissionModeAllowed(effectiveDefaultOrImplicit, permissionModeConstraints).allowed) {
    const fallbackOrder = ["default", "plan", "dontAsk", "acceptEdits", "auto", "bypass"];
    const fallbackMode =
      fallbackOrder.find((candidate) => allowedPermissionModes.includes(candidate)) ??
      allowedPermissionModes[0] ??
      "plan";
    setPath(effective, "desktop.defaultPermissionMode", fallbackMode);
    tightenedFields.push({
      path: "desktop.defaultPermissionMode",
      from: rawEffectiveDefault,
      to: fallbackMode,
      source: "permission_mode_lockout"
    });
  }

  validateEquaxisConfig(effective, "team-policy-pack");

  const lockedHooksAllowlist = Object.freeze(structuredClone(pack.hooksAllowlist));
  if (localHooksAllowlist) {
    const teamHookKeys = new Set(pack.hooksAllowlist.map(hookEntryKey));
    const unauthorizedHooks = localHooksAllowlist.filter((entry) => !teamHookKeys.has(hookEntryKey(entry)));
    if (unauthorizedHooks.length > 0) {
      ignoredLooseningAttempts.push({ path: "hooksAllowlist", attempted: unauthorizedHooks, kept: pack.hooksAllowlist, reason: "team_hooks_allowlist_locked" });
    }
    if (localHooksAllowlist.length < pack.hooksAllowlist.length) {
      ignoredLooseningAttempts.push({ path: "hooksAllowlist", attempted: localHooksAllowlist, kept: pack.hooksAllowlist, reason: "cannot_downgrade_team_hooks_allowlist" });
    }
  }

  const lockedWorkspaceKeyFingerprints = Object.freeze([...new Set(pack.trustedWorkspaceKeyFingerprints)]);
  if (localKeyFingerprints) {
    const teamFpSet = new Set(lockedWorkspaceKeyFingerprints);
    const untrustedFps = localKeyFingerprints.filter((fp) => !teamFpSet.has(fp));
    const missingTeamFps = lockedWorkspaceKeyFingerprints.filter((fp) => !localKeyFingerprints.includes(fp));
    if (untrustedFps.length > 0 || missingTeamFps.length > 0) {
      ignoredLooseningAttempts.push({
        path: "trustedWorkspaceKeyFingerprints",
        attempted: localKeyFingerprints,
        kept: [...lockedWorkspaceKeyFingerprints],
        reason: "cannot_downgrade_or_bypass_team_key_fingerprints"
      });
    }
  }

  return {
    ok: true,
    verification,
    effectiveConfig: effective,
    hooksAllowlist: [...lockedHooksAllowlist],
    trustedWorkspaceKeyFingerprints: [...lockedWorkspaceKeyFingerprints],
    permissionModeConstraints: {
      allowedPermissionModes: [...allowedPermissionModes],
      disableZen: permissionModeConstraints.disableZen,
      disableBypass: permissionModeConstraints.disableBypass
    },
    mergeReport: {
      packId: pack.packId,
      teamName: pack.teamName,
      revision: pack.revision,
      signerKeyId: pack.signerKeyId,
      payloadSha256: verification.payloadSha256,
      tightenedFields,
      ignoredLooseningAttempts,
      lockedHooksAllowlist: [...lockedHooksAllowlist],
      lockedWorkspaceKeyFingerprints: [...lockedWorkspaceKeyFingerprints],
      allowedPermissionModes: [...allowedPermissionModes],
      disableZen: permissionModeConstraints.disableZen,
      disableBypass: permissionModeConstraints.disableBypass
    }
  };
}

/**
 * 生成强制脱敏与源码正文剥离的只读企业审计快照 JSON。
 */
export function exportEnterpriseAuditSnapshot({ pack = null, mergeReport = null, otlpStats = null, routerAudit = null } = {}) {
  const rawSnapshot = {
    schemaVersion: 1,
    readOnly: true,
    exportedAt: new Date().toISOString(),
    policyPack: pack && typeof pack === "object"
      ? {
          packId: pack.packId ?? null,
          teamName: pack.teamName ?? null,
          revision: pack.revision ?? null,
          issuedAt: pack.issuedAt ?? null,
          signerKeyId: pack.signerKeyId ?? null,
          signaturePresent: Boolean(pack.signature),
          hooksAllowlist: Array.isArray(pack.hooksAllowlist) ? pack.hooksAllowlist : [],
          trustedWorkspaceKeyFingerprints: Array.isArray(pack.trustedWorkspaceKeyFingerprints) ? pack.trustedWorkspaceKeyFingerprints : [],
          allowedPermissionModes: Array.isArray(pack.allowedPermissionModes) ? pack.allowedPermissionModes : null,
          disableZen: pack.disableZen === true,
          disableBypass: pack.disableBypass === true
        }
      : null,
    mergeReport: mergeReport ?? null,
    otlp: otlpStats ?? null,
    routerAudit: routerAudit ?? null
  };
  const { value: safeSnapshot, stats } = stripSourceBodyAndRedact(rawSnapshot, { mode: "full" });
  return Object.freeze({ ...safeSnapshot, redactions: stats });
}
