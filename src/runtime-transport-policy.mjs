/**
 * 桌面端运行时传输策略单一事实源（单栈化收敛路线决策 + Direct/Hub 旁路漂移审计）。
 *
 * 架构收敛方向：
 * - 本地执行（`local` / `cloud`）统一收敛至单实例受管 Hub Daemon（`preferred: "hub"`），
 *   保留 `"direct"` 仅作为受审计的故障降级通道（`fallback: "direct"`），以便遥测统计并逐步淘汰 Direct RPC 旁路；
 * - 远端 SSH 工作区（`executionEnv: "ssh"`）必须锁定 `"ssh"` 且严禁静默降级至本地 Direct RPC（`fallback: null`）。
 */

export const DESKTOP_TRANSPORT_MODES = Object.freeze({
  HUB: "hub",
  DIRECT: "direct",
  SSH: "ssh"
});

export const VALID_EXECUTION_ENVS = Object.freeze(["local", "cloud", "ssh"]);

export const DESKTOP_TRANSPORT_REASON_CODES = Object.freeze({
  SSH_REMOTE_EXECUTION_ENV: "ssh_remote_execution_env",
  SSH_REMOTE_OVERRIDES_FORCE_DIRECT: "ssh_remote_overrides_force_direct",
  FORCE_DIRECT_RPC_OVERRIDE: "force_direct_rpc_override",
  HUB_DAEMON_MANAGED_ENABLED: "hub_daemon_managed_enabled",
  HUB_DAEMON_MANAGED_CLOUD: "hub_daemon_managed_cloud",
  HUB_DAEMON_POLICY_DEFAULT: "hub_daemon_policy_default",
  HUB_DAEMON_MANAGED_DISABLED: "hub_daemon_managed_disabled",
  HUB_DAEMON_MANAGED_DISABLED_CLOUD: "hub_daemon_managed_disabled_cloud"
});

/**
 * 桌面端 `AgentBackend` 两条执行通路（Direct Pi RPC vs Hub Daemon）的基线能力清单，
 * 供无参审计或遥测快照比对参考。
 */
export const BASELINE_DIRECT_RPC_METHODS = Object.freeze([
  "start",
  "stop",
  "isAlive",
  "prompt",
  "abort",
  "compact",
  "setModel",
  "setThinkingLevel",
  "setMode",
  "isPermissionModeSynced",
  "getState",
  "getAvailableModels",
  "getCommands",
  "getStderr",
  "onEvent",
  "onExit",
  "resolveApprovalDialog",
  "getPendingApprovals",
  "listSessionApprovalRules",
  "revokeSessionApprovalRule"
]);

export const BASELINE_HUB_BACKEND_METHODS = Object.freeze([
  "start",
  "stop",
  "detach",
  "getLastCursor",
  "isAlive",
  "prompt",
  "abort",
  "compact",
  "setModel",
  "setThinkingLevel",
  "setMode",
  "isPermissionModeSynced",
  "getState",
  "getStderr",
  "onEvent",
  "onExit",
  "resolveApprovalDialog",
  "getPendingApprovals",
  "listSessionApprovalRules",
  "revokeSessionApprovalRule"
]);

const VALID_EXECUTION_ENV_SET = new Set(VALID_EXECUTION_ENVS);

function normalizeExecutionEnv(raw) {
  if (raw === undefined || raw === null || raw === "") {
    return "local";
  }
  if (typeof raw !== "string") {
    throw new RangeError(
      `Invalid executionEnv: expected string ("local" | "cloud" | "ssh"), received ${typeof raw}`
    );
  }
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return "local";
  if (!VALID_EXECUTION_ENV_SET.has(normalized)) {
    throw new RangeError(
      `Invalid executionEnv: "${raw}" (expected "local" | "cloud" | "ssh")`
    );
  }
  return normalized;
}

function normalizePlatform(raw) {
  if (typeof raw === "string" && raw.trim()) {
    return raw.trim().toLowerCase();
  }
  return process.platform;
}

function normalizeOptionalBoolean(raw, fieldName) {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "boolean") return raw;
  throw new TypeError(`Invalid ${fieldName}: expected boolean or undefined, received ${typeof raw}`);
}

function buildPlatformHintSuffix(platform, isPackaged) {
  if (isPackaged && platform === "win32") {
    return " Windows 打包态下 Hub Daemon 通过 #sandbox/spawn-managed (ELECTRON_RUN_AS_NODE=1) 托管启动，如回环启动失败仅允许记录遥测后回退 Direct。";
  }
  if (isPackaged) {
    return ` ${platform} 打包态下由受管派生通道拉起本地 Hub Daemon，并持续采集回退事件以验证单栈稳定性。`;
  }
  return "";
}

/**
 * 解析桌面端会话首选执行传输通道与单栈收敛建议。
 *
 * @param {{
 *   executionEnv?: "local" | "cloud" | "ssh" | string;
 *   hubDaemonManaged?: boolean;
 *   forceDirectRpc?: boolean;
 *   isPackaged?: boolean;
 *   platform?: string;
 * }} [options]
 * @returns {{
 *   preferred: "hub" | "direct" | "ssh";
 *   fallback: "direct" | null;
 *   reason: string;
 *   consolidationHint: string;
 *   executionEnv: "local" | "cloud" | "ssh";
 *   isLegacyBypass: boolean;
 *   targetTransport: "hub" | "ssh";
 *   platform: string;
 *   isPackaged: boolean;
 * }}
 */
export function resolvePreferredDesktopTransport(options = {}) {
  if (options !== null && options !== undefined && (typeof options !== "object" || Array.isArray(options))) {
    throw new TypeError("resolvePreferredDesktopTransport expects an options object");
  }
  const safeOptions = options ?? {};
  const executionEnv = normalizeExecutionEnv(safeOptions.executionEnv);
  const hubDaemonManaged = normalizeOptionalBoolean(
    safeOptions.hubDaemonManaged,
    "hubDaemonManaged"
  );
  const forceDirectRpc = normalizeOptionalBoolean(safeOptions.forceDirectRpc, "forceDirectRpc") ?? false;
  const isPackaged = normalizeOptionalBoolean(safeOptions.isPackaged, "isPackaged") ?? false;
  const platform = normalizePlatform(safeOptions.platform);
  const platformSuffix = buildPlatformHintSuffix(platform, isPackaged);

  // 1. SSH 远端工作区严格锁定 SSH 隧道，严禁静默回退本地 Direct RPC 以免破坏主机隔离边界
  if (executionEnv === "ssh") {
    const reason = forceDirectRpc
      ? DESKTOP_TRANSPORT_REASON_CODES.SSH_REMOTE_OVERRIDES_FORCE_DIRECT
      : DESKTOP_TRANSPORT_REASON_CODES.SSH_REMOTE_EXECUTION_ENV;
    return {
      preferred: DESKTOP_TRANSPORT_MODES.SSH,
      fallback: null,
      reason,
      consolidationHint: forceDirectRpc
        ? "SSH 远端工作区强制锁定 ssh 通道，已忽略 forceDirectRpc 标志以避免误落盘或误执行到本机。"
        : "SSH 远端工作区保持独立 ssh 隔离通道；本地工作区应统一收敛至单实例受管 Hub Daemon。",
      executionEnv,
      isLegacyBypass: false,
      targetTransport: DESKTOP_TRANSPORT_MODES.SSH,
      platform,
      isPackaged
    };
  }

  // 2. 显式强制直连旁路（排障/回归对比），显式记录降级原因供遥测追踪并提示后续清理
  if (forceDirectRpc) {
    return {
      preferred: DESKTOP_TRANSPORT_MODES.DIRECT,
      fallback: null,
      reason: DESKTOP_TRANSPORT_REASON_CODES.FORCE_DIRECT_RPC_OVERRIDE,
      consolidationHint:
        `当前由 forceDirectRpc 强制锁定 Direct RPC 旁路（已标记遥测降级）。排障完成后请移除该覆盖开关并收敛至单实例受管 Hub Daemon，避免双栈能力漂移与失去 Detach/Reattach 保活能力。${platformSuffix}`,
      executionEnv,
      isLegacyBypass: true,
      targetTransport: DESKTOP_TRANSPORT_MODES.HUB,
      platform,
      isPackaged
    };
  }

  // 3. 显式关闭受管 Hub（历史默认设置 system.hubDaemonManaged=false）：记录降级原因并引导迁移
  if (hubDaemonManaged === false) {
    const reason =
      executionEnv === "cloud"
        ? DESKTOP_TRANSPORT_REASON_CODES.HUB_DAEMON_MANAGED_DISABLED_CLOUD
        : DESKTOP_TRANSPORT_REASON_CODES.HUB_DAEMON_MANAGED_DISABLED;
    return {
      preferred: DESKTOP_TRANSPORT_MODES.DIRECT,
      fallback: null,
      reason,
      consolidationHint:
        `当前因 hubDaemonManaged=false 仍走历史 Direct RPC 旁路。建议开启单实例受管 Hub Daemon（system.hubDaemonManaged=true）以统一 Desktop/CLI/PA 控制面、支持关窗 Detach/Reattach 保活并推动淘汰 Direct 旁路。${platformSuffix}`,
      executionEnv,
      isLegacyBypass: true,
      targetTransport: DESKTOP_TRANSPORT_MODES.HUB,
      platform,
      isPackaged
    };
  }

  // 4. 默认推荐与已启用受管 Hub：本地单栈收敛至 Hub，保留受审计的 direct 故障降级路径
  const reason =
    hubDaemonManaged === true
      ? executionEnv === "cloud"
        ? DESKTOP_TRANSPORT_REASON_CODES.HUB_DAEMON_MANAGED_CLOUD
        : DESKTOP_TRANSPORT_REASON_CODES.HUB_DAEMON_MANAGED_ENABLED
      : DESKTOP_TRANSPORT_REASON_CODES.HUB_DAEMON_POLICY_DEFAULT;

  return {
    preferred: DESKTOP_TRANSPORT_MODES.HUB,
    fallback: DESKTOP_TRANSPORT_MODES.DIRECT,
    reason,
    consolidationHint:
      `已对齐单栈化收敛路线（首选单实例受管 Hub Daemon）。仅在 Hub 进程启动或回环健康检查失败时触发受审计的 direct 降级，待 Direct 缺失能力清零且降级率为 0 后可正式下线 Direct RPC 旁路。${platformSuffix}`,
    executionEnv,
    isLegacyBypass: false,
    targetTransport: DESKTOP_TRANSPORT_MODES.HUB,
    platform,
    isPackaged
  };
}

function normalizeMethodList(raw, fieldName) {
  if (raw === undefined || raw === null) {
    return { set: new Set(), invalidEntries: [] };
  }
  if (typeof raw === "string" || typeof raw[Symbol.iterator] !== "function") {
    throw new TypeError(`Invalid ${fieldName}: expected an iterable of method names`);
  }
  const set = new Set();
  const invalidEntries = [];
  for (const entry of raw) {
    if (typeof entry !== "string") {
      invalidEntries.push(entry);
      continue;
    }
    const trimmed = entry.trim();
    if (!trimmed) {
      invalidEntries.push(entry);
      continue;
    }
    set.add(trimmed);
  }
  return { set, invalidEntries };
}

/**
 * 审计桌面端 Direct RPC 与 Hub Daemon 两条执行通路的能力方法集漂移。
 *
 * - `directOnly`：仅在 Direct 存在、Hub 缺失的方法（阻断 Direct 旁路下线的硬缺口）；
 * - `hubOnly`：仅在 Hub 存在、Direct 缺失的方法（体现双栈维护税与 Direct 能力滞后）；
 * - `canRetireDirectBypass`：当且仅当 `directOnly.length === 0`（Hub 100% 覆盖 Direct 方法）时为 true。
 *
 * @param {{
 *   directMethods?: Iterable<string>;
 *   hubMethods?: Iterable<string>;
 * }} [params]
 */
export function auditDesktopBypassDrift({ directMethods = [], hubMethods = [] } = {}) {
  const { set: directSet, invalidEntries: invalidDirect } = normalizeMethodList(
    directMethods,
    "directMethods"
  );
  const { set: hubSet, invalidEntries: invalidHub } = normalizeMethodList(
    hubMethods,
    "hubMethods"
  );

  const shared = [];
  const directOnly = [];
  const hubOnly = [];

  for (const method of directSet) {
    if (hubSet.has(method)) {
      shared.push(method);
    } else {
      directOnly.push(method);
    }
  }
  for (const method of hubSet) {
    if (!directSet.has(method)) {
      hubOnly.push(method);
    }
  }

  shared.sort();
  directOnly.sort();
  hubOnly.sort();

  const unionSize = shared.length + directOnly.length + hubOnly.length;
  const parityRatio = unionSize === 0 ? 1 : Number((shared.length / unionSize).toFixed(4));
  const hubCoverageOfDirect =
    directSet.size === 0 ? 1 : Number((shared.length / directSet.size).toFixed(4));
  const hasDrift = directOnly.length > 0 || hubOnly.length > 0;
  const blockingDirectRetirement = directOnly.length > 0;
  const canRetireDirectBypass = !blockingDirectRetirement;

  const recommendations = [];
  if (directOnly.length > 0) {
    recommendations.push(
      `补齐 Hub Daemon 控制面缺失的 ${directOnly.length} 项 Direct 能力（${directOnly.join(", ")}），以解除 Direct RPC 下线阻断。`
    );
  }
  if (hubOnly.length > 0) {
    recommendations.push(
      `Hub 已独有 ${hubOnly.length} 项能力（${hubOnly.join(", ")}）；切勿继续向 Direct RPC 反向复制新能力，优先推动默认切换至 Hub。`
    );
  }
  if (!hasDrift) {
    recommendations.push("Direct 与 Hub 方法面完全对齐，可按灰度观测结果推进 Direct RPC 旁路退役。");
  }

  return {
    ok: !hasDrift && invalidDirect.length === 0 && invalidHub.length === 0,
    hasDrift,
    blockingDirectRetirement,
    canRetireDirectBypass,
    directCount: directSet.size,
    hubCount: hubSet.size,
    sharedCount: shared.length,
    parityRatio,
    hubCoverageOfDirect,
    shared,
    directOnly,
    hubOnly,
    invalidEntryCount: invalidDirect.length + invalidHub.length,
    summary: hasDrift
      ? `检测到双栈能力漂移：directOnly=${directOnly.length}，hubOnly=${hubOnly.length}，Hub 对 Direct 覆盖率 ${(hubCoverageOfDirect * 100).toFixed(1)}%`
      : `Direct 与 Hub 方法面无漂移（共 ${shared.length} 项对齐）`,
    recommendations
  };
}
