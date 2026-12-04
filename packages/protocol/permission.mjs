export const PERMISSION_MODES = [
  {
    id: "default",
    label: "Default",
    labelZh: "默认审批",
    description: "Prompts on high-risk actions and sensitive path writes.",
    descriptionZh: "常规操作放行，高风险命令与敏感路径写入需审批。"
  },
  {
    id: "acceptEdits",
    label: "Accept Edits",
    labelZh: "自动接受编辑",
    description: "Auto-approves workspace edits; high-risk shell & protected paths stay guarded.",
    descriptionZh: "自动放行工作区内文件编辑；受保护路径与高风险 Bash 仍拦截。"
  },
  {
    id: "plan",
    label: "Plan Mode",
    labelZh: "只读规划",
    description: "Strict read-only exploration; produces an execution plan for confirmation.",
    descriptionZh: "强制只读探索，拦截一切写入与变更命令，输出计划卡片待确认。",
    readOnly: true
  },
  {
    id: "auto",
    label: "Auto",
    labelZh: "受控自治",
    description: "Low-friction execution bounded by Equaxis deterministic policy and cost brake.",
    descriptionZh: "受确定性安全策略与成本熔断保护的低摩擦自治执行。"
  },
  {
    id: "dontAsk",
    label: "Don't Ask",
    labelZh: "静默拒批",
    description: "Headless-strict: rejects any operation requiring interactive approval.",
    descriptionZh: "严格无头模式：自动拒绝所有需要人工审批的高风险动作。"
  },
  {
    id: "bypass",
    label: "Bypass",
    labelZh: "沙箱跳过",
    description: "Allowed only inside isolated bwrap/container/os-sandbox environments; blocked on host.",
    descriptionZh: "仅限隔离沙箱（bwrap/container/os-sandbox）内允许启用，宿主机强制禁止。",
    requiresSandbox: true
  }
];

const VALID_MODE_IDS = new Set(PERMISSION_MODES.map((m) => m.id));

/**
 * 校验权限模式是否为已知的 6 档枚举之一。
 */
export function isValidPermissionMode(value) {
  return typeof value === "string" && VALID_MODE_IDS.has(value);
}

/**
 * 获取权限模式元信息，未知时回退 default。
 */
export function getPermissionModeMeta(mode) {
  return PERMISSION_MODES.find((item) => item.id === mode) ?? PERMISSION_MODES[0];
}

export const RISK = Object.freeze({
  LOW: "low",
  MEDIUM: "medium",
  HIGH: "high",
  BLOCKED: "blocked"
});

/**
 * 真正提供进程级/内核级边界隔离的沙箱后端（显式不含无内核隔离的 ssh）。
 */
export const ISOLATED_SANDBOX_BACKENDS = Object.freeze([
  "bwrap",
  "seatbelt",
  "windows-restricted-token",
  "windows-appcontainer",
  "container",
  "docker",
  "podman",
  "microvm",
  "firecracker"
]);

export const PLAN_READ_ONLY_TOOLS = new Set([
  "read",
  "grep",
  "find",
  "ls",
  "ast_inspect",
  "tool_search",
  "tool_schedule",
  "advisor_consult",
  "web_crawl",
  "search",
  "crawl",
  "scrape",
  "code_graph_query",
  "wiki_search",
  "wiki_graph",
  "goal_status"
]);

export const MUTATING_SHELL_HINTS_RE =
  /\b(git\s+(add|commit|push|pull|merge|rebase|cherry-pick|reset|clean|checkout|restore|switch|stash|branch\s+-[dDmM]|tag\s+-[dD]|worktree\s+(add|remove|prune))|npm\s+(install|i|ci|uninstall|update|publish|run|exec)|pnpm\s+(add|install|remove|update)|yarn\s+(add|install|remove)|cargo\s+(add|install|build|run|test)|pip\s+(install|uninstall)|rm|del|rmdir|rd|mv|move|cp|copy|mkdir|touch|truncate|chmod|chown|sed\s+-i|tee)\b/i;

/**
 * 将 6 档桌面权限模式投影为 Reliability 运行时配置视图，供策略指纹与前后端共享。
 */
export function projectReliabilityConfigForMode(baseConfig = {}, mode = "default", sandboxed = false) {
  const safeBase = baseConfig && typeof baseConfig === "object" && !Array.isArray(baseConfig) ? baseConfig : {};
  const safeApproval =
    safeBase.approval && typeof safeBase.approval === "object" && !Array.isArray(safeBase.approval)
      ? safeBase.approval
      : {};
  const base = {
    ...safeBase,
    approval: { ...safeApproval }
  };

  switch (mode) {
    case "acceptEdits":
    case "auto":
      return {
        ...base,
        mode: "enforce",
        desktopPermissionMode: mode,
        approval: { ...base.approval, highRiskBash: true, writesOutsideWorkspace: true }
      };
    case "plan":
      return {
        ...base,
        mode: "enforce",
        desktopPermissionMode: "plan",
        readOnly: true,
        approval: {
          ...base.approval,
          highRiskBash: true,
          writesOutsideWorkspace: true,
          externalEditPolicy: "deny"
        }
      };
    case "dontAsk":
      return {
        ...base,
        mode: "enforce",
        desktopPermissionMode: "dontAsk",
        headlessStrict: true,
        approval: { ...base.approval, highRiskBash: true, writesOutsideWorkspace: true }
      };
    case "bypass":
      return {
        ...base,
        mode: sandboxed ? "audit" : "enforce",
        desktopPermissionMode: sandboxed ? "bypass" : "denied-bypass"
      };
    case "default":
    default:
      return {
        ...base,
        mode: "enforce",
        desktopPermissionMode: isValidPermissionMode(mode) ? mode : "default",
        approval: { ...base.approval, highRiskBash: true, writesOutsideWorkspace: true }
      };
  }
}

/**
 * 纯同步 6 档权限决策函数，供 reliability-harness 与 Desktop 主进程共同消费。
 * 返回 `{ allowed, decision: "allow" | "ask" | "deny", mode, risk, reason, sandboxed }`。
 */
export function evaluateDesktopPermissionMode({
  mode,
  toolName,
  input = {},
  classification = { risk: RISK.MEDIUM, reason: "unclassified tool call", approval: false },
  sandboxed = false,
  isOutsideWorkspace = false
} = {}) {
  const isSandboxed = Boolean(sandboxed);
  const name = String(toolName ?? "");
  const safeInput = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const safeClass =
    classification && typeof classification === "object"
      ? classification
      : { risk: RISK.MEDIUM, reason: "unclassified tool call", approval: false };

  if (!isValidPermissionMode(mode)) {
    return {
      allowed: false,
      decision: "deny",
      mode: "default",
      risk: RISK.BLOCKED,
      reason: `Invalid permission mode "${String(mode)}" (fail-closed)`,
      sandboxed: isSandboxed
    };
  }

  // 硬边界：非隔离沙箱环境严禁 bypass 模式
  if (mode === "bypass" && !isSandboxed) {
    return {
      allowed: false,
      decision: "deny",
      mode,
      risk: RISK.BLOCKED,
      reason: "Bypass mode execution denied: isolated sandbox (bwrap/container/os-sandbox) is required.",
      sandboxed: false
    };
  }

  if (mode === "bypass" && isSandboxed) {
    if (safeClass.redactInput) {
      return {
        allowed: false,
        decision: "deny",
        mode,
        risk: RISK.BLOCKED,
        reason: safeClass.reason ?? "possible raw secret in tool arguments",
        sandboxed: true,
        redactInput: true
      };
    }
    return {
      allowed: true,
      decision: "allow",
      mode,
      risk: safeClass.risk ?? RISK.LOW,
      reason: "Approved via bypass mode inside isolated sandbox",
      sandboxed: true
    };
  }

  // 除隔离沙箱内的 bypass 外，所有模式均不得绕过 Equaxis 硬拦截（受保护路径 / 裸密钥）
  if (safeClass.risk === RISK.BLOCKED) {
    return {
      allowed: false,
      decision: "deny",
      mode,
      risk: RISK.BLOCKED,
      reason: safeClass.reason ?? "Blocked by deterministic policy",
      sandboxed: isSandboxed,
      ...(safeClass.redactInput ? { redactInput: true } : {})
    };
  }

  // Plan Mode：严格只读探索，拦截一切写入与变更命令
  if (mode === "plan") {
    if (name === "bash" || name === "powershell") {
      const command = String(safeInput.command ?? "");
      if (safeClass.risk !== RISK.LOW || MUTATING_SHELL_HINTS_RE.test(command)) {
        return {
          allowed: false,
          decision: "deny",
          mode,
          risk: RISK.BLOCKED,
          reason: `Plan Mode read-only guard blocked non-read-only ${name} command (${safeClass.reason})`,
          sandboxed: isSandboxed
        };
      }
      return {
        allowed: true,
        decision: "allow",
        mode,
        risk: safeClass.risk,
        reason: `Read-only ${name} exploration allowed in Plan Mode`,
        sandboxed: isSandboxed
      };
    }

    const isReadOnlyAstRename = name === "ast_rename" && safeInput.apply !== true;
    const isReadOnlyMemory = name === "memory" && safeInput.command === "view";
    const isInMemoryLsp = (name === "lsp_probe" || name === "dap_probe") && safeInput.mode !== "process";

    if (PLAN_READ_ONLY_TOOLS.has(name) || isReadOnlyAstRename || isReadOnlyMemory || isInMemoryLsp) {
      return {
        allowed: true,
        decision: "allow",
        mode,
        risk: RISK.LOW,
        reason: `Read-only tool "${name}" allowed in Plan Mode`,
        sandboxed: isSandboxed
      };
    }

    return {
      allowed: false,
      decision: "deny",
      mode,
      risk: RISK.BLOCKED,
      reason: `Plan Mode is strictly read-only: "${name}" write/mutation is blocked`,
      sandboxed: isSandboxed
    };
  }

  const isFileWriteTool =
    name === "write" || name === "edit" || (name === "ast_rename" && safeInput.apply === true);
  const isShellTool = name === "bash" || name === "powershell";
  const externalWriteNeedsApproval = Boolean(
    isFileWriteTool && isOutsideWorkspace && safeClass.reason !== "external edit root auto-approved"
  );
  const requiresApproval =
    Boolean(safeClass.approval) || safeClass.risk === RISK.HIGH || externalWriteNeedsApproval;

  if (mode === "default") {
    if (isFileWriteTool || requiresApproval) {
      return {
        allowed: false,
        decision: "ask",
        mode,
        risk: safeClass.risk ?? RISK.MEDIUM,
        reason: `Approval required in Default mode: ${safeClass.reason}`,
        sandboxed: isSandboxed
      };
    }
    if (isShellTool && safeClass.risk !== RISK.LOW) {
      return {
        allowed: false,
        decision: "ask",
        mode,
        risk: safeClass.risk ?? RISK.MEDIUM,
        reason: `Approval required for non-allowlisted bash in Default mode: ${safeClass.reason}`,
        sandboxed: isSandboxed
      };
    }
    return {
      allowed: true,
      decision: "allow",
      mode,
      risk: safeClass.risk ?? RISK.LOW,
      reason: safeClass.reason ?? "Allowed in Default mode",
      sandboxed: isSandboxed
    };
  }

  if (mode === "acceptEdits") {
    if (isFileWriteTool && !requiresApproval) {
      return {
        allowed: true,
        decision: "allow",
        mode,
        risk: safeClass.risk ?? RISK.MEDIUM,
        reason: "Workspace file edit auto-approved in Accept Edits mode",
        sandboxed: isSandboxed
      };
    }
    if (requiresApproval) {
      return {
        allowed: false,
        decision: "ask",
        mode,
        risk: safeClass.risk ?? RISK.HIGH,
        reason: `Approval required in Accept Edits mode: ${safeClass.reason}`,
        sandboxed: isSandboxed
      };
    }
    return {
      allowed: true,
      decision: "allow",
      mode,
      risk: safeClass.risk ?? RISK.LOW,
      reason: safeClass.reason ?? "Allowed in Accept Edits mode",
      sandboxed: isSandboxed
    };
  }

  if (mode === "auto") {
    if (requiresApproval) {
      return {
        allowed: false,
        decision: "ask",
        mode,
        risk: safeClass.risk ?? RISK.HIGH,
        reason: `High-risk boundary in Auto mode: ${safeClass.reason}`,
        sandboxed: isSandboxed
      };
    }
    return {
      allowed: true,
      decision: "allow",
      mode,
      risk: safeClass.risk ?? RISK.LOW,
      reason: safeClass.reason ?? "Allowed in Auto mode",
      sandboxed: isSandboxed
    };
  }

  // dontAsk：无头严格模式，任何需要人工审批的操作一律直接拒绝
  if (requiresApproval) {
    return {
      allowed: false,
      decision: "deny",
      mode,
      risk: safeClass.risk ?? RISK.HIGH,
      reason: `Don't Ask mode rejected interactive-approval operation: ${safeClass.reason}`,
      sandboxed: isSandboxed
    };
  }

  return {
    allowed: true,
    decision: "allow",
    mode,
    risk: safeClass.risk ?? RISK.LOW,
    reason: safeClass.reason ?? "Allowed in Don't Ask mode",
    sandboxed: isSandboxed
  };
}
