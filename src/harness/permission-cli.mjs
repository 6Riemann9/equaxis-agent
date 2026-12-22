import {
  PERMISSION_MODES,
  getPermissionModeMeta,
  isPermissionModeAllowed,
  isValidPermissionMode,
  projectReliabilityConfigForMode
} from "#protocol/permission";
import {
  PLAN_MODE_SYSTEM_CONSTRAINT,
  extractPlanConfirmationContextFromMessages,
  shouldRequestPlanConfirmation
} from "#protocol/plan-mode";
import {
  clearSessionApprovalRules,
  listSessionApprovalRules,
  revokeSessionApprovalRule
} from "./approval-flow.mjs";
import { loadEquaxisConfigLayers } from "../equaxis-config.mjs";

const VALID_MODES_TEXT = PERMISSION_MODES.map((m) => m.id).join(", ");
const PLAN_EXIT_MODES = new Set(["acceptEdits", "default", "auto"]);
const NON_INTERACTIVE_UI_MODES = new Set(["rpc", "print", "json"]);

// Plan Mode 只读约束提示（复用 #protocol/plan-mode 单一事实源：区分纯只读问答与实施规划）
export { PLAN_MODE_SYSTEM_CONSTRAINT };

/**
 * 从环境变量读取并校验桌面/CLI 注入的 7 档权限模式。
 * @param {Record<string, string | undefined>} [env]
 * @returns {string | null}
 */
export function readDesktopPermissionMode(env = process.env) {
  const raw = typeof env?.EQUAXIS_DESKTOP_PERMISSION_MODE === "string"
    ? env.EQUAXIS_DESKTOP_PERMISSION_MODE.trim()
    : "";
  return raw && isValidPermissionMode(raw) ? raw : null;
}

/**
 * 创建会话级热更新权限模式控制器，同时兼容外部环境变量的动态覆盖（如安全测试与 Desktop RPC）。
 * @param {{ readEnvMode?: () => string | null }} [options]
 */
export function createPermissionModeController({ readEnvMode = readDesktopPermissionMode } = {}) {
  const usesProcessEnv = readEnvMode === readDesktopPermissionMode;
  let activeMode = readEnvMode();
  let lastEnvMode = activeMode;
  return {
    sync() {
      const envMode = readEnvMode();
      if (envMode !== lastEnvMode) {
        lastEnvMode = envMode;
        activeMode = envMode;
      }
      return activeMode;
    },
    get: () => activeMode,
    set: (nextMode) => {
      activeMode = nextMode;
      if (usesProcessEnv) {
        if (nextMode) process.env.EQUAXIS_DESKTOP_PERMISSION_MODE = nextMode;
        else delete process.env.EQUAXIS_DESKTOP_PERMISSION_MODE;
        lastEnvMode = readEnvMode();
      }
    }
  };
}

/**
 * 判定当前工作区在 Desktop Default 模式下是否处于受信任且真正生效的隔离沙箱内。
 * 仅在受信任项目且非 host/ssh 回退时开启沙箱内无害非白名单脚本降噪放行（fail-closed）。
 * @param {{ cwd?: string; desktopMode?: string | null; processSandboxed?: boolean; env?: Record<string, string | undefined> }} [params]
 * @returns {boolean}
 */
export function resolveEffectiveShellSandboxed({
  cwd,
  desktopMode,
  processSandboxed = false,
  env = process.env
} = {}) {
  if (desktopMode !== "default" || !cwd) return false;
  try {
    const layers = loadEquaxisConfigLayers(cwd);
    if (layers?.projectTrusted !== true) return false;
    const rawExecEnv = String(env?.EQUAXIS_DESKTOP_EXECUTION_ENV ?? "").trim().toLowerCase();
    if (rawExecEnv === "ssh" || rawExecEnv === "host") return false;
    if (rawExecEnv === "cloud" || Boolean(processSandboxed)) return true;
    const sbCfg = layers?.effective?.sandbox ?? {};
    const enabled = sbCfg.enabled !== false;
    const fallbackAllowed = sbCfg.fallbackAllowed === true;
    const effectiveTier = String(sbCfg.defaultTier ?? "os-sandbox").trim().toLowerCase();
    return enabled && !fallbackAllowed && (effectiveTier === "os-sandbox" || effectiveTier === "container");
  } catch {
    // catch-ok: 配置层读取失败时保守关闭沙箱自动放行（fail-closed）
    return false;
  }
}

/**
 * 将用户输入参数规范化为已知的 7 档模式 ID（保留未知值交由 transition fail-closed 拦截）。
 * @param {unknown} rawArg
 * @returns {string}
 */
export function normalizePermissionModeInput(rawArg) {
  const trimmed = typeof rawArg === "string" ? rawArg.trim() : "";
  if (!trimmed) return "";
  if (isValidPermissionMode(trimmed)) return trimmed;
  const lower = trimmed.toLowerCase();
  const matched = PERMISSION_MODES.find((item) => item.id.toLowerCase() === lower);
  return matched ? matched.id : trimmed;
}

/**
 * 校验 7 档权限模式切换合法性，在非隔离沙箱环境下硬性拦截 bypass，并执行组织级权限模式封禁（allowedPermissionModes / disableZen / disableBypass）。
 * @param {{ currentMode?: string | null; targetMode?: unknown; sandboxed?: boolean; baseConfig?: Record<string, unknown>; allowedPermissionModes?: readonly string[]; disableZen?: boolean; disableBypass?: boolean }} [params]
 */
export function resolvePermissionModeTransition({
  currentMode = "default",
  targetMode,
  sandboxed = false,
  baseConfig = {},
  allowedPermissionModes,
  disableZen = false,
  disableBypass = false
} = {}) {
  const isSandboxed = Boolean(sandboxed);
  const embeddedConstraints =
    baseConfig && typeof baseConfig === "object" && baseConfig.permissionModeConstraints && typeof baseConfig.permissionModeConstraints === "object"
      ? baseConfig.permissionModeConstraints
      : {};
  const constraints = {
    ...(Array.isArray(allowedPermissionModes)
      ? { allowedPermissionModes }
      : Array.isArray(embeddedConstraints.allowedPermissionModes)
        ? { allowedPermissionModes: embeddedConstraints.allowedPermissionModes }
        : {}),
    disableZen: disableZen === true || embeddedConstraints.disableZen === true,
    disableBypass: disableBypass === true || embeddedConstraints.disableBypass === true
  };
  const fallbackSafeMode =
    ["default", "plan", "dontAsk", "acceptEdits", "auto", "bypass"].find(
      (candidate) =>
        !(candidate === "bypass" && !isSandboxed) &&
        isPermissionModeAllowed(candidate, constraints).allowed
    ) ?? "default";
  const safeCurrent =
    isValidPermissionMode(currentMode) &&
    !(currentMode === "bypass" && !isSandboxed) &&
    isPermissionModeAllowed(currentMode, constraints).allowed
      ? currentMode
      : fallbackSafeMode;
  const rawTarget = typeof targetMode === "string" ? targetMode.trim() : "";

  if (!isValidPermissionMode(rawTarget)) {
    const meta = getPermissionModeMeta(safeCurrent);
    const projected = projectReliabilityConfigForMode(baseConfig, safeCurrent, isSandboxed);
    const reason = `Unsupported permission mode "${String(targetMode ?? "")}". Valid modes: ${VALID_MODES_TEXT}.`;
    return {
      ok: false,
      mode: safeCurrent,
      meta,
      projected,
      summary: `${reason} Keeping "${safeCurrent}" (${meta.label}).`,
      reason
    };
  }

  const policyCheck = isPermissionModeAllowed(rawTarget, constraints);
  if (!policyCheck.allowed) {
    const meta = getPermissionModeMeta(safeCurrent);
    const projected = projectReliabilityConfigForMode(baseConfig, safeCurrent, isSandboxed);
    const reason = policyCheck.reason;
    return {
      ok: false,
      mode: safeCurrent,
      meta,
      projected,
      summary: `${reason} Keeping "${safeCurrent}" (${meta.label}).`,
      reason
    };
  }

  if (rawTarget === "bypass" && !isSandboxed) {
    const meta = getPermissionModeMeta(safeCurrent);
    const projected = projectReliabilityConfigForMode(baseConfig, safeCurrent, false);
    const reason =
      "Bypass mode is forbidden outside an isolated sandbox (!sandboxed): requires bwrap/container/os-sandbox.";
    return {
      ok: false,
      mode: safeCurrent,
      meta,
      projected,
      summary: `${reason} Keeping "${safeCurrent}" (${meta.label}).`,
      reason
    };
  }

  const meta = getPermissionModeMeta(rawTarget);
  const projected = projectReliabilityConfigForMode(baseConfig, rawTarget, isSandboxed);
  const envLabel = isSandboxed ? "isolated sandbox" : "host";
  const summary =
    rawTarget === "zen"
      ? `⚠ 风险提示：已开启 ${meta.id} (${meta.label} / ${meta.labelZh}) [${envLabel}]，已无视所有风险检查、受保护路径、明文密钥拦截、连接器限制与沙箱约束，请谨慎确认每条操作`
      : `Permission mode set to ${meta.id} (${meta.label} / ${meta.labelZh}) [${envLabel}]: ${meta.description}`;
  return {
    ok: true,
    mode: rawTarget,
    meta,
    projected,
    summary
  };
}

/**
 * 格式化当前权限模式状态及全部 7 档权限选项文本（供无 UI 环境或 /mode 状态展示使用）。
 * @param {string | null | undefined} currentMode
 * @param {boolean} [sandboxed]
 * @returns {string}
 */
export function formatPermissionModeStatus(currentMode = "default", sandboxed = false) {
  const isSandboxed = Boolean(sandboxed);
  const explicit = isValidPermissionMode(currentMode) ? currentMode : null;
  const activeId = explicit ?? "default";
  const activeMeta = getPermissionModeMeta(activeId);
  const suffix = explicit ? "" : " (session override unset)";
  const lines = [
    `Active permission mode: ${activeMeta.id} (${activeMeta.label} / ${activeMeta.labelZh})${suffix} [sandbox=${isSandboxed ? "isolated" : "host"}]`,
    `  ${activeMeta.description}`,
    "",
    "Available modes (use /mode <id>):"
  ];
  for (const item of PERMISSION_MODES) {
    const marker = item.id === activeId ? "*" : " ";
    const lockNote = item.requiresSandbox && !isSandboxed ? " [blocked on host: requires isolated sandbox]" : "";
    lines.push(`  ${marker} ${item.id.padEnd(12)} ${item.label} (${item.labelZh})${lockNote}`);
    lines.push(`    ${item.description}`);
  }
  return lines.join("\n");
}

/**
 * 构造退出 Plan Mode 的确认跳转选项列表（acceptEdits / default / auto / 仅沙箱可选 bypass / 保持 plan）。
 * @param {boolean} [sandboxed]
 */
export function buildPlanConfirmationOptions(sandboxed = false) {
  const isSandboxed = Boolean(sandboxed);
  const exitModes = isSandboxed ? [...PLAN_EXIT_MODES, "bypass"] : [...PLAN_EXIT_MODES];
  const options = exitModes.map((modeId) => {
    const meta = getPermissionModeMeta(modeId);
    return {
      id: modeId,
      mode: modeId,
      label: `${meta.id} — Switch to ${meta.label} (${meta.labelZh})`,
      description: meta.description,
      keepPlan: false
    };
  });
  const planMeta = getPermissionModeMeta("plan");
  options.push({
    id: "plan",
    mode: "plan",
    label: `${planMeta.id} — Keep ${planMeta.label} (${planMeta.labelZh})`,
    description: planMeta.description,
    keepPlan: true
  });
  return options;
}

const MODE_ZH_DESCRIPTIONS = Object.freeze({
  default: "常规操作放行，高风险命令与敏感路径写入需审批确认",
  acceptEdits: "自动放行工作区内文件编辑；受保护路径与高风险 Bash 仍需审批",
  plan: "强制只读探索，拦截一切写入与变更命令，输出执行计划待确认",
  auto: "受确定性安全策略与成本熔断保护的低摩擦自治执行",
  dontAsk: "严格无头拒批：仅放行只读与低风险白名单操作，需审批项自动拒绝",
  bypass: "仅限隔离沙箱内跳过常规审批拦截（仍拦截明文密钥泄露）",
  zen: "高危无限制：无视所有风险放开全部权限（跳过审批、受保护路径、密钥拦截与沙箱约束）"
});

/**
 * 构造 /mode 交互选择菜单的 6 档选项文本与对应模式（简体中文标题与安全语义说明，保留测试兼容标签）。
 * @param {string | null | undefined} currentMode
 * @param {boolean} [sandboxed]
 * @param {{ allowBypassInSandbox?: boolean }} [options]
 */
export function buildModeSelectOptions(currentMode = "default", sandboxed = false, options = {}) {
  const isSandboxed = Boolean(sandboxed);
  const allowBypassInSandbox = Boolean(options?.allowBypassInSandbox);
  const activeId = isValidPermissionMode(currentMode) ? currentMode : null;
  return PERMISSION_MODES.map((item) => {
    const isCurrent = item.id === activeId;
    const isBypassBlocked = Boolean(item.requiresSandbox && !isSandboxed);
    const titleZh = item.labelZh || item.label;
    const tagParts = [];
    if (isCurrent) tagParts.push("[当前]", "[current]");
    if (isBypassBlocked) {
      const policyNote = allowBypassInSandbox
        ? "策略拦截：当前非隔离宿主机环境"
        : "策略拦截：非隔离沙箱且未启用 allowBypassInSandbox";
      tagParts.push(`[${policyNote}]`, "[sandbox required]");
    } else if (item.requiresSandbox) {
      tagParts.push("[隔离沙箱可用]");
    } else if (item.unrestricted) {
      tagParts.push("[高危无限制]");
    }
    const suffix = tagParts.length > 0 ? ` ${tagParts.join(" ")}` : "";
    const descZh = isBypassBlocked
      ? allowBypassInSandbox
        ? "受策略拦截：当前处于宿主机非隔离环境，需先进入 bwrap/container/os-sandbox 隔离沙箱"
        : "受策略拦截：当前处于非隔离沙箱环境且未启用 allowBypassInSandbox，宿主机强制禁止跳过审批"
      : (MODE_ZH_DESCRIPTIONS[item.id] ?? item.descriptionZh ?? item.description);
    return {
      id: item.id,
      mode: item.id,
      titleZh,
      descriptionZh: descZh,
      blocked: isBypassBlocked,
      label: `${item.id} — ${titleZh}（${item.label}）${suffix}：${descZh}`
    };
  });
}

/**
 * 从 select 返回选项字符串或裸模式 ID 中解析目标权限模式 ID。
 * @param {unknown} selection
 * @returns {string | null}
 */
export function parsePermissionModeSelection(selection) {
  if (typeof selection !== "string") return null;
  const trimmed = selection.trim();
  if (!trimmed) return null;
  if (isValidPermissionMode(trimmed)) return trimmed;
  const token = trimmed.split(/[\s—:]+/)[0] ?? "";
  const normalized = normalizePermissionModeInput(token);
  if (isValidPermissionMode(normalized)) return normalized;
  const byLabel = PERMISSION_MODES.find((item) => item.label.toLowerCase() === trimmed.toLowerCase());
  return byLabel ? byLabel.id : null;
}

/**
 * 在 Plan Mode 下构造附加的只读约束消息（挂载为 custom message，保持静态 systemPrompt 前缀逐字节稳定）。
 * @param {string | null | undefined} permissionMode
 * @param {string} [promptText]
 */
export function buildPlanModeMessage(permissionMode, promptText = "") {
  if (permissionMode !== "plan") return undefined;
  if (String(promptText).includes("<equaxis_plan_mode>")) return undefined;
  return {
    customType: "equaxis-plan-mode",
    content: PLAN_MODE_SYSTEM_CONSTRAINT,
    display: false,
    details: { mode: "plan" }
  };
}

/**
 * 判断当前上下文是否支持阻塞式交互选择器；当 allowRpc=false 时绝不阻塞 --mode rpc / print / json。
 * @param {any} ctx
 * @param {{ allowRpc?: boolean }} [options]
 */
export function canUseInteractiveSelect(ctx, { allowRpc = false } = {}) {
  if (!ctx?.hasUI || typeof ctx?.ui?.select !== "function") return false;
  if (!allowRpc && typeof ctx?.mode === "string" && NON_INTERACTIVE_UI_MODES.has(ctx.mode)) {
    return false;
  }
  return true;
}

export const EQUAXIS_MODE_RESULT_STATUS_KEY = "equaxis.mode_result";

function applyModeTransition({
  ctx,
  currentMode,
  targetMode,
  sandboxed,
  baseConfig,
  setActiveMode,
  trace,
  updateStatus,
  source
}) {
  const transition = resolvePermissionModeTransition({
    currentMode,
    targetMode,
    sandboxed,
    baseConfig
  });
  if (!transition.ok) {
    trace?.(ctx, "permission_mode_rejected", {
      kind: "policy",
      currentMode: currentMode ?? null,
      targetMode,
      sandboxed,
      source,
      reason: transition.reason
    });
    const reasonText = transition.reason ?? transition.summary;
    ctx?.ui?.setStatus?.(
      EQUAXIS_MODE_RESULT_STATUS_KEY,
      JSON.stringify({
        ok: false,
        requestedMode: targetMode,
        mode: transition.mode,
        reason: reasonText
      })
    );
    ctx?.ui?.notify?.(reasonText, "warning");
    return transition;
  }
  setActiveMode(transition.mode);
  trace?.(ctx, "permission_mode_changed", {
    kind: "policy",
    previousMode: currentMode ?? null,
    permissionMode: transition.mode,
    sandboxed,
    source
  });
  updateStatus?.(ctx);
  ctx?.ui?.setStatus?.(
    EQUAXIS_MODE_RESULT_STATUS_KEY,
    JSON.stringify({
      ok: true,
      requestedMode: targetMode,
      mode: transition.mode
    })
  );
  ctx?.ui?.notify?.(transition.summary, transition.mode === "zen" ? "warning" : "info");
  return transition;
}

/**
 * 注册 /approval-rules 斜杠命令：查看、按 ID/签名/序号撤销或清空会话级审批记忆规则。
 * @param {any} pi
 * @param {any} deps
 */
export function registerApprovalRulesCommand(pi, deps) {
  const { getState, trace, updateStatus } = deps ?? {};
  pi.registerCommand("approval-rules", {
    description: "List or revoke session-scoped approval rules: [list] | revoke <id|signature|index> | clear",
    getArgumentCompletions: (prefix) => {
      const q = String(prefix ?? "").trim().toLowerCase();
      const base = [
        { value: "list", label: "list — Show active session approval rules" },
        { value: "revoke ", label: "revoke <id|signature> — Revoke a session approval rule" },
        { value: "clear", label: "clear — Clear all session approval rules" }
      ];
      return base.filter((item) => item.value.toLowerCase().startsWith(q));
    },
    handler: async (args, ctx) => {
      const state = getState?.();
      const raw = String(args ?? "").trim();
      const tokens = raw ? raw.split(/\s+/) : [];
      const sub = (tokens[0] ?? "list").toLowerCase();

      if (!raw || sub === "list") {
        const rules = listSessionApprovalRules(state);
        if (rules.length === 0) {
          ctx?.ui?.notify?.("No session approval rules active.", "info");
          return;
        }
        const lines = rules.map(
          (r, idx) =>
            `  ${idx + 1}. [${r.id}] ${r.signature}${r.summary ? ` — ${r.summary}` : ""}`
        );
        ctx?.ui?.notify?.(
          `Active session approval rules (${rules.length}):\n${lines.join("\n")}\nUse /approval-rules revoke <id|signature|index> to revoke.`,
          "info"
        );
        return;
      }

      if (sub === "clear") {
        const removed = clearSessionApprovalRules(state);
        trace?.(ctx, "session_approval_rules_cleared", { removed });
        updateStatus?.(ctx);
        ctx?.ui?.notify?.(`Cleared ${removed} session approval rule(s).`, "info");
        return;
      }

      if (sub === "revoke") {
        const target = raw.slice(tokens[0].length).trim();
        if (!target) {
          ctx?.ui?.notify?.("Usage: /approval-rules revoke <id|signature|index>", "warning");
          return;
        }
        const ok = revokeSessionApprovalRule(state, target);
        if (ok) {
          trace?.(ctx, "session_approval_rule_revoked", { target });
          updateStatus?.(ctx);
          ctx?.ui?.notify?.(`Revoked session approval rule: ${target}`, "info");
        } else {
          ctx?.ui?.notify?.(`Session approval rule not found: ${target}`, "warning");
        }
        return;
      }

      ctx?.ui?.notify?.("Usage: /approval-rules [list] | revoke <id|signature|index> | clear", "warning");
    }
  });
}

/**
 * 注册 /mode 斜杠命令：无参且有交互 UI 时弹出 7 档菜单，无 UI 时打印格式化状态；带参时校验切换。
 * @param {any} pi
 * @param {any} deps
 */
export function registerPermissionModeCommand(pi, deps) {
  const { getActiveMode, setActiveMode, getConfig, isSandboxed, getState, trace, updateStatus } = deps;

  if (typeof getState === "function") {
    registerApprovalRulesCommand(pi, { getState, trace, updateStatus });
  }

  pi.registerCommand("mode", {
    description: `Show or switch permission mode (${VALID_MODES_TEXT})`,
    getArgumentCompletions: (prefix) => {
      const q = String(prefix ?? "").trim().toLowerCase();
      return PERMISSION_MODES
        .filter((item) => item.id.toLowerCase().startsWith(q))
        .map((item) => ({ value: item.id, label: `${item.id} — ${item.labelZh} (${item.label})` }));
    },
    handler: async (args, ctx) => {
      const sandboxed = Boolean(isSandboxed?.());
      const currentMode = getActiveMode?.() ?? null;
      const rawArg = String(args ?? "").trim();

      if (!rawArg) {
        if (canUseInteractiveSelect(ctx, { allowRpc: true })) {
          const cfg = getConfig?.();
          const allowBypassInSandbox = Boolean(
            cfg?.allowBypassInSandbox ??
            cfg?.approval?.allowBypassInSandbox ??
            cfg?.reliability?.allowBypassInSandbox ??
            cfg?.reliability?.approval?.allowBypassInSandbox ??
            cfg?.sandbox?.allowBypassInSandbox
          );
          const choices = buildModeSelectOptions(currentMode, sandboxed, { allowBypassInSandbox });
          const activeMeta = getPermissionModeMeta(currentMode ?? "default");
          const currentLabel = currentMode ? `${activeMeta.labelZh} (${currentMode})` : `${activeMeta.labelZh} (默认未锁定)`;
          const envBadge = sandboxed ? "隔离沙箱" : "宿主机";
          let selected;
          try {
            selected = await ctx.ui.select(
              `选择 Equaxis 权限模式（当前：${currentLabel} · 环境：${envBadge}）`,
              choices.map((item) => item.label),
              ctx?.signal ? { signal: ctx.signal } : undefined
            );
          } catch {
            // catch-ok: 用户取消交互权限选择器时静默退出不报错
            return;
          }
          if (!selected) return;
          const targetMode = parsePermissionModeSelection(selected) ?? selected;
          const orgConstraints =
            cfg && typeof cfg === "object" ? cfg.permissionModeConstraints : undefined;
          if (
            targetMode === "zen" &&
            currentMode !== "zen" &&
            isPermissionModeAllowed("zen", orgConstraints).allowed &&
            canUseInteractiveSelect(ctx, { allowRpc: false })
          ) {
            const confirmed = await ctx.ui.confirm?.(
              "⚠ 确认开启 Zen 模式（无视所有风险）",
              "Zen 模式将无视所有风险并放开全部权限：跳过审批、受保护路径（.env/.git）、明文密钥拦截、连接器限制与 OS 沙箱隔离。确定继续？"
            );
            if (!confirmed) {
              ctx?.ui?.notify?.("已取消切换 Zen 模式", "info");
              return;
            }
          }
          applyModeTransition({
            ctx,
            currentMode,
            targetMode,
            sandboxed,
            baseConfig: cfg,
            setActiveMode,
            trace,
            updateStatus,
            source: "command_select"
          });
          return;
        }
        ctx?.ui?.notify?.(formatPermissionModeStatus(currentMode, sandboxed), "info");
        return;
      }

      const targetMode = normalizePermissionModeInput(rawArg);
      const currentConfig = getConfig?.();
      const orgConstraints =
        currentConfig && typeof currentConfig === "object" ? currentConfig.permissionModeConstraints : undefined;
      if (
        targetMode === "zen" &&
        currentMode !== "zen" &&
        isPermissionModeAllowed("zen", orgConstraints).allowed &&
        canUseInteractiveSelect(ctx, { allowRpc: false })
      ) {
        const confirmed = await ctx.ui.confirm?.(
          "⚠ 确认开启 Zen 模式（无视所有风险）",
          "Zen 模式将无视所有风险并放开全部权限：跳过审批、受保护路径（.env/.git）、明文密钥拦截、连接器限制与 OS 沙箱隔离。确定继续？"
        );
        if (!confirmed) {
          ctx?.ui?.notify?.("已取消切换 Zen 模式", "info");
          return;
        }
      }
      const transition = applyModeTransition({
        ctx,
        currentMode,
        targetMode,
        sandboxed,
        baseConfig: currentConfig,
        setActiveMode,
        trace,
        updateStatus,
        source: "command_arg"
      });
      if (!transition.ok && ctx?.mode === "rpc") {
        throw new Error(transition.reason ?? transition.summary);
      }
    }
  });
}

/**
 * 在 agent_end 时检查是否处于 Plan Mode 与交互 TUI；仅当本轮产出实施计划（非纯只读问答/空回复/中止）时弹出确认跳转菜单，绝不阻塞 --mode rpc。
 * @param {{
 *   ctx: any;
 *   activeMode: string | null | undefined;
 *   sandboxed?: boolean;
 *   baseConfig?: Record<string, any>;
 *   setActiveMode?: (nextMode: string | null) => void;
 *   trace?: any;
 *   updateStatus?: (ctx: any) => void;
 *   event?: any;
 *   messages?: any[];
 *   userPrompt?: string;
 *   assistantText?: string;
 *   hasTodoPlan?: boolean;
 *   aborted?: boolean;
 * }} params
 */
export async function handlePlanModeAgentEnd({
  ctx,
  activeMode,
  sandboxed = false,
  baseConfig = {},
  setActiveMode,
  trace,
  updateStatus,
  event,
  messages,
  userPrompt,
  assistantText,
  hasTodoPlan = false,
  aborted = false
}) {
  if (event?.willRetry === true) return null;
  if (activeMode !== "plan") return null;
  if (!canUseInteractiveSelect(ctx, { allowRpc: false })) return null;

  const rawMessages = Array.isArray(messages)
    ? messages
    : Array.isArray(event?.messages)
      ? event.messages
      : typeof ctx?.sessionManager?.getBranch === "function"
        ? ctx.sessionManager.getBranch()
        : [];
  const extracted = extractPlanConfirmationContextFromMessages(rawMessages);
  // steer / followUp 后 rawMessages 末条 user 消息才是当前回合真实输入，优先于可能过时的 lastUserPrompt
  const effectiveUserPrompt =
    typeof extracted.userPrompt === "string" && extracted.userPrompt.trim()
      ? extracted.userPrompt
      : typeof userPrompt === "string"
        ? userPrompt
        : "";
  const effectiveAssistantText =
    typeof assistantText === "string" && assistantText.trim()
      ? assistantText
      : extracted.assistantText;
  const effectiveHasTodoPlan = Boolean(hasTodoPlan) || extracted.hasTodoPlan;
  const effectiveAborted = Boolean(aborted) || extracted.aborted;

  if (
    !shouldRequestPlanConfirmation({
      userPrompt: effectiveUserPrompt,
      assistantText: effectiveAssistantText,
      hasTodoPlan: effectiveHasTodoPlan,
      aborted: effectiveAborted
    })
  ) {
    return { changed: false, mode: "plan", cancelled: false, skipped: "read_only_qa" };
  }

  const isSandboxed = Boolean(sandboxed);
  const options = buildPlanConfirmationOptions(isSandboxed);
  let selected;
  try {
    selected = await ctx.ui.select(
      "Plan Mode finished — confirm next permission mode:",
      options.map((item) => item.label),
      ctx?.signal ? { signal: ctx.signal } : undefined
    );
  } catch {
    return { changed: false, mode: "plan", cancelled: true };
  }

  if (!selected) {
    return { changed: false, mode: "plan", cancelled: true };
  }

  const targetMode = parsePermissionModeSelection(selected);
  if (!targetMode || targetMode === "plan") {
    ctx?.ui?.notify?.("Staying in Plan Mode (strict read-only).", "info");
    return { changed: false, mode: "plan", cancelled: false };
  }

  const transition = applyModeTransition({
    ctx,
    currentMode: "plan",
    targetMode,
    sandboxed: isSandboxed,
    baseConfig,
    setActiveMode,
    trace,
    updateStatus,
    source: "plan_confirmation"
  });
  return {
    changed: transition.ok,
    mode: transition.mode,
    transition
  };
}
