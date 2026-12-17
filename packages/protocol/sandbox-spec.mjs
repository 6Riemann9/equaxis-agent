import { randomUUID } from "node:crypto";

export const SANDBOX_SPEC_VERSION = 1;
export const ISOLATION_TIERS = ["host", "worktree", "os-sandbox", "container", "ssh"];
export const NETWORK_POLICIES = ["none", "loopback", "allowlist", "full"];
export const NETWORK_ISOLATION_MODES = Object.freeze([
  "kernel-none",
  "kernel-allowlist",
  "kernel-loopback",
  "kernel-wfp",
  "proxy-env",
  "unrestricted"
]);
export const ESCALATION_KINDS = ["filesystem", "network", "process", "capability"];

const SHELL_ENGINES = new Set([
  "windows-restricted-token", "windows-appcontainer", "bwrap", "seatbelt", "docker", "podman", "git-worktree"
]);

/**
 * Only copy bounded execution metadata into the transcript. This also runs
 * when reading saved sessions so unknown fields never become display labels.
 * @param {unknown} raw
 */
export function summarizeShellExecution(raw) {
  if (!raw || typeof raw !== "object") return undefined;
  const v = /** @type {Record<string, unknown>} */ (raw);
  if (typeof v.effectiveTier !== "string" || !ISOLATION_TIERS.includes(v.effectiveTier)) return undefined;
  return {
    effectiveTier: v.effectiveTier,
    ...(typeof v.requestedTier === "string" && ISOLATION_TIERS.includes(v.requestedTier)
      ? { requestedTier: v.requestedTier } : {}),
    ...(typeof v.engine === "string" && SHELL_ENGINES.has(v.engine) ? { engine: v.engine } : {}),
    ...(typeof v.networkIsolationMode === "string" && NETWORK_ISOLATION_MODES.includes(v.networkIsolationMode)
      ? { networkIsolationMode: v.networkIsolationMode } : {}),
    ...(typeof v.kernelIsolated === "boolean" ? { kernelIsolated: v.kernelIsolated } : {}),
    ...(typeof v.networkEnforcedByKernel === "boolean" ? { networkEnforcedByKernel: v.networkEnforcedByKernel } : {}),
    ...(typeof v.exitCode === "number" && Number.isSafeInteger(v.exitCode) ? { exitCode: v.exitCode } : {}),
    ...(v.blockedBySandbox === true ? { blockedBySandbox: true } : {}),
    ...(v.escalated === true ? { escalated: true } : {}),
    ...(v.fallbackUsed === true ? { fallbackUsed: true } : {}),
    ...(v.writeRootWarning === true || (typeof v.stderr === "string" && v.stderr.includes("[SANDBOX_WRITE_ROOT]"))
      ? { writeRootWarning: true } : {})
  };
}

/**
 * 校验 networkIsolationMode 是否属于受支持的协议枚举值。
 * @param {unknown} mode
 * @returns {boolean}
 */
export function isValidNetworkIsolationMode(mode) {
  return typeof mode === "string" && NETWORK_ISOLATION_MODES.includes(mode.trim());
}

/**
 * 规范化网络隔离状态元数据，保留可选诊断说明字段。
 * @param {{ networkEnforcedByKernel?: boolean; networkIsolationMode?: string; networkIsolationReason?: string }} [input]
 * @returns {{ networkEnforcedByKernel: boolean; networkIsolationMode: "kernel-none" | "kernel-allowlist" | "kernel-loopback" | "kernel-wfp" | "proxy-env" | "unrestricted"; networkIsolationReason?: string }}
 */
export function normalizeNetworkIsolationMetadata(input = {}) {
  const mode = String(input?.networkIsolationMode ?? "unrestricted").trim();
  if (!NETWORK_ISOLATION_MODES.includes(mode)) {
    throw new Error(`Invalid networkIsolationMode: "${mode}"`);
  }
  const reason =
    typeof input?.networkIsolationReason === "string" && input.networkIsolationReason.trim()
      ? input.networkIsolationReason.trim()
      : undefined;
  return {
    networkEnforcedByKernel: Boolean(input?.networkEnforcedByKernel),
    networkIsolationMode: /** @type {"kernel-none" | "kernel-allowlist" | "kernel-loopback" | "kernel-wfp" | "proxy-env" | "unrestricted"} */ (mode),
    ...(reason ? { networkIsolationReason: reason } : {})
  };
}

/**
 * 返回隔离等级数值权重，数值越高隔离越强。
 */
export function isolationTierRank(tier) {
  const idx = ISOLATION_TIERS.indexOf(String(tier ?? ""));
  return idx === -1 ? -1 : idx;
}

function normalizeStringList(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    const trimmed = String(item ?? "").trim();
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

function normalizeContainerSpec(input) {
  const raw = input.container && typeof input.container === "object" && !Array.isArray(input.container)
    ? input.container
    : null;
  const legacyImage = input.containerImage ? String(input.containerImage).trim() : "";
  if (!raw && !legacyImage) return undefined;

  const image = String(raw?.image ?? legacyImage ?? "").trim() || undefined;
  const reuseSession = raw?.reuseSession !== false;
  const memoryMb = Number.isFinite(Number(raw?.memoryMb)) && Number(raw.memoryMb) > 0
    ? Math.floor(Number(raw.memoryMb))
    : undefined;
  const pidsLimit = Number.isFinite(Number(raw?.pidsLimit)) && Number(raw.pidsLimit) > 0
    ? Math.floor(Number(raw.pidsLimit))
    : undefined;
  const allowHostGateway = typeof raw?.allowHostGateway === "boolean" ? raw.allowHostGateway : undefined;
  const extraHosts = normalizeStringList(raw?.extraHosts);

  return {
    ...(image ? { image } : {}),
    reuseSession,
    ...(memoryMb !== undefined ? { memoryMb } : {}),
    ...(pidsLimit !== undefined ? { pidsLimit } : {}),
    ...(allowHostGateway !== undefined ? { allowHostGateway } : {}),
    ...(extraHosts.length > 0 ? { extraHosts } : {})
  };
}

function isSafeSshToken(value) {
  return Boolean(value) && !value.startsWith("-") && !/[\s\0\r\n]/.test(value);
}

function normalizeSshSpec(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const host = String(raw.host ?? "").trim();
  if (!host) {
    throw new Error("SandboxSpec.ssh.host is required when ssh is configured");
  }
  if (!isSafeSshToken(host)) {
    throw new Error(`Unsafe SandboxSpec.ssh.host: "${host}"`);
  }
  const user = raw.user ? String(raw.user).trim() : undefined;
  if (user !== undefined && !isSafeSshToken(user)) {
    throw new Error(`Unsafe SandboxSpec.ssh.user: "${user}"`);
  }
  const port = raw.port !== undefined && raw.port !== null && raw.port !== ""
    ? Number(raw.port)
    : undefined;
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new Error(`Invalid SandboxSpec.ssh.port: ${raw.port}`);
  }
  const identityFile = raw.identityFile ? String(raw.identityFile).trim() : undefined;
  if (identityFile !== undefined && (identityFile.startsWith("-") || /[\0\r\n]/.test(identityFile))) {
    throw new Error("Invalid SandboxSpec.ssh.identityFile");
  }
  const remoteCwd = raw.remoteCwd ? String(raw.remoteCwd).trim() : undefined;
  if (remoteCwd !== undefined && /[\0\r\n]/.test(remoteCwd)) {
    throw new Error("Invalid SandboxSpec.ssh.remoteCwd");
  }
  const connectTimeoutSec = Number.isFinite(Number(raw.connectTimeoutSec)) && Number(raw.connectTimeoutSec) > 0
    ? Math.floor(Number(raw.connectTimeoutSec))
    : undefined;
  const controlPersistSec = raw.controlPersistSec !== undefined && Number.isFinite(Number(raw.controlPersistSec))
    ? Math.max(0, Math.floor(Number(raw.controlPersistSec)))
    : undefined;
  const strictHostKeyChecking = raw.strictHostKeyChecking
    ? String(raw.strictHostKeyChecking).trim()
    : undefined;
  if (strictHostKeyChecking !== undefined && !["yes", "no", "accept-new", "ask"].includes(strictHostKeyChecking)) {
    throw new Error(`Invalid SandboxSpec.ssh.strictHostKeyChecking: "${strictHostKeyChecking}"`);
  }

  return {
    host,
    ...(user ? { user } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(identityFile ? { identityFile } : {}),
    ...(remoteCwd ? { remoteCwd } : {}),
    ...(connectTimeoutSec !== undefined ? { connectTimeoutSec } : {}),
    ...(controlPersistSec !== undefined ? { controlPersistSec } : {}),
    ...(strictHostKeyChecking ? { strictHostKeyChecking } : {})
  };
}

function normalizeWindowsSandboxSpec(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rawMode = raw.mode ? String(raw.mode).trim() : "auto";
  // 兼容旧配置中的 "fallback" 写法，统一归一化为 "restricted-token"
  const mode = rawMode === "fallback" ? "restricted-token" : rawMode;
  if (!["restricted-token", "elevated-user", "appcontainer", "auto"].includes(mode)) {
    throw new Error(`Invalid SandboxSpec.windowsSandbox.mode: "${rawMode}"`);
  }
  const elevatedUser = raw.elevatedUser ? String(raw.elevatedUser).trim() : undefined;
  const cleanupAclOnExit = raw.cleanupAclOnExit !== false;
  const maxProcesses = Number.isFinite(Number(raw.maxProcesses)) && Number(raw.maxProcesses) > 0
    ? Math.floor(Number(raw.maxProcesses))
    : undefined;
  const maxMemoryMb = Number.isFinite(Number(raw.maxMemoryMb)) && Number(raw.maxMemoryMb) > 0
    ? Math.floor(Number(raw.maxMemoryMb))
    : undefined;

  return {
    mode,
    ...(elevatedUser ? { elevatedUser } : {}),
    cleanupAclOnExit,
    ...(maxProcesses !== undefined ? { maxProcesses } : {}),
    ...(maxMemoryMb !== undefined ? { maxMemoryMb } : {})
  };
}

/**
 * 构造并规范化不可变 SandboxSpec 契约对象。
 */
export function createSandboxSpec(input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("SandboxSpec input must be a plain object");
  }
  const cwd = String(input.cwd ?? "").trim();
  if (!cwd) {
    throw new Error("SandboxSpec.cwd is required");
  }
  const projectRoot = String(input.projectRoot ?? cwd).trim() || cwd;
  const tier = String(input.tier ?? "host").trim();
  if (!ISOLATION_TIERS.includes(tier)) {
    throw new Error(`Invalid SandboxSpec.tier: "${tier}"`);
  }
  const network = String(input.network ?? "full").trim();
  if (!NETWORK_POLICIES.includes(network)) {
    throw new Error(`Invalid SandboxSpec.network: "${network}"`);
  }
  const timeoutMsRaw = Number(input.timeoutMs ?? 60_000);
  const timeoutMs = Number.isFinite(timeoutMsRaw) && timeoutMsRaw > 0
    ? Math.floor(timeoutMsRaw)
    : 60_000;
  const outputIdleTimeoutMsRaw = Number(input.outputIdleTimeoutMs ?? 0);
  const outputIdleTimeoutMs =
    Number.isFinite(outputIdleTimeoutMsRaw) && outputIdleTimeoutMsRaw > 0
      ? Math.floor(outputIdleTimeoutMsRaw)
      : 0;

  const envPolicyRaw = input.envPolicy && typeof input.envPolicy === "object" ? input.envPolicy : {};
  const envPolicy = {
    scrub: envPolicyRaw.scrub !== false,
    allowlist: normalizeStringList(envPolicyRaw.allowlist),
    extra: envPolicyRaw.extra && typeof envPolicyRaw.extra === "object" ? { ...envPolicyRaw.extra } : {},
    allowSecretExtra: envPolicyRaw.allowSecretExtra === true,
    ...(typeof envPolicyRaw.stripPiEnv === "boolean" ? { stripPiEnv: envPolicyRaw.stripPiEnv } : {})
  };

  const worktreeRaw = input.worktree && typeof input.worktree === "object" ? input.worktree : null;
  const worktree = worktreeRaw
    ? {
        enabled: worktreeRaw.enabled !== false,
        branch: worktreeRaw.branch ? String(worktreeRaw.branch).trim() : undefined,
        includeSync: worktreeRaw.includeSync === true,
        cleanupOnExit: worktreeRaw.cleanupOnExit === true
      }
    : null;

  const container = normalizeContainerSpec(input);
  const ssh = normalizeSshSpec(input.ssh);
  if (tier === "ssh" && !ssh?.host) {
    throw new Error("SandboxSpec.ssh.host is required when tier is \"ssh\"");
  }
  const windowsSandbox = normalizeWindowsSandboxSpec(input.windowsSandbox);
  const containerImage = (input.containerImage ? String(input.containerImage).trim() : undefined) ?? container?.image;

  let networkIsolationMode;
  if (input.networkIsolationMode !== undefined && input.networkIsolationMode !== null) {
    const candidateMode = String(input.networkIsolationMode).trim();
    if (!NETWORK_ISOLATION_MODES.includes(candidateMode)) {
      throw new Error(`Invalid SandboxSpec.networkIsolationMode: "${candidateMode}"`);
    }
    networkIsolationMode = candidateMode;
  }
  const networkIsolationReason =
    typeof input.networkIsolationReason === "string" && input.networkIsolationReason.trim()
      ? input.networkIsolationReason.trim()
      : undefined;

  return {
    version: SANDBOX_SPEC_VERSION,
    cwd,
    projectRoot,
    tier,
    fallbackAllowed: Boolean(input.fallbackAllowed),
    writablePaths: normalizeStringList(input.writablePaths),
    readOnlyPaths: normalizeStringList(input.readOnlyPaths),
    protectedPaths: normalizeStringList(input.protectedPaths),
    network,
    ...(networkIsolationMode ? { networkIsolationMode } : {}),
    ...(networkIsolationReason ? { networkIsolationReason } : {}),
    allowedHosts: normalizeStringList(input.allowedHosts),
    timeoutMs,
    ...(outputIdleTimeoutMs > 0 ? { outputIdleTimeoutMs } : {}),
    envPolicy,
    worktree,
    containerImage,
    container,
    ssh,
    windowsSandbox,
    homeDir: input.homeDir ? String(input.homeDir).trim() : undefined,
    shareAuth: Boolean(input.shareAuth)
  };
}

/**
 * 校验 SandboxSpec 结构与关键不变式，返回 `{ ok, errors }`。
 */
export function validateSandboxSpec(spec) {
  const errors = [];
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
    return { ok: false, errors: ["spec must be an object"] };
  }
  if (!String(spec.cwd ?? "").trim()) errors.push("cwd is required");
  if (!ISOLATION_TIERS.includes(String(spec.tier ?? ""))) errors.push(`invalid tier: ${spec.tier}`);
  if (!NETWORK_POLICIES.includes(String(spec.network ?? ""))) errors.push(`invalid network: ${spec.network}`);
  if (!Array.isArray(spec.writablePaths)) errors.push("writablePaths must be an array");
  if (!Array.isArray(spec.readOnlyPaths)) errors.push("readOnlyPaths must be an array");
  if (spec.protectedPaths !== undefined && !Array.isArray(spec.protectedPaths)) {
    errors.push("protectedPaths must be an array");
  }
  if (!Array.isArray(spec.allowedHosts)) errors.push("allowedHosts must be an array");
  if (!Number.isFinite(spec.timeoutMs) || spec.timeoutMs <= 0) errors.push("timeoutMs must be positive");
  if (spec.tier === "ssh") {
    const host = String(spec.ssh?.host ?? "").trim();
    if (!isSafeSshToken(host)) {
      errors.push("ssh.host is required and must be a valid safe host when tier is ssh");
    }
  }
  if (spec.windowsSandbox !== undefined && spec.windowsSandbox !== null) {
    const winMode = spec.windowsSandbox?.mode ? String(spec.windowsSandbox.mode) : "auto";
    if (!["restricted-token", "elevated-user", "appcontainer", "auto"].includes(winMode)) {
      errors.push(`invalid windowsSandbox.mode: ${winMode}`);
    }
  }
  if (spec.networkIsolationMode !== undefined && spec.networkIsolationMode !== null) {
    const mode = String(spec.networkIsolationMode).trim();
    if (!NETWORK_ISOLATION_MODES.includes(mode)) {
      errors.push(`invalid networkIsolationMode: ${spec.networkIsolationMode}`);
    }
  }
  if (
    spec.networkIsolationReason !== undefined &&
    spec.networkIsolationReason !== null &&
    typeof spec.networkIsolationReason !== "string"
  ) {
    errors.push("networkIsolationReason must be a string");
  }
  return { ok: errors.length === 0, errors };
}

/**
 * 构造结构化沙箱受阻提权请求（EscalationRequest）。
 */
export function createEscalationRequest(input = {}) {
  const kind = String(input.kind ?? "capability").trim();
  if (!ESCALATION_KINDS.includes(kind)) {
    throw new Error(`Invalid EscalationRequest.kind: "${kind}"`);
  }
  const reason = String(input.reason ?? "").trim() || "Blocked by sandbox policy";
  const currentTier = String(input.currentTier ?? "host").trim();
  const requestedTier = String(input.requestedTier ?? currentTier).trim();
  return {
    id: String(input.id ?? "").trim() || `esc-${randomUUID().slice(0, 12)}`,
    kind,
    reason,
    blockedTarget: input.blockedTarget ? String(input.blockedTarget) : undefined,
    currentTier,
    requestedTier,
    escalatable: input.escalatable !== false,
    suggestedSpec: input.suggestedSpec ?? null,
    command: input.command ? String(input.command) : undefined,
    toolCallId: input.toolCallId ? String(input.toolCallId) : undefined,
    createdAt: input.createdAt ? String(input.createdAt) : new Date().toISOString()
  };
}
