import fs from "node:fs";
import {
  PERMISSION_MODES,
  type InlineReviewComment,
  type PermissionCheckResult,
  type PermissionMode,
  type PermissionModeMeta
} from "../shared/protocol.js";
import { importRepoModule, resolveRepoRoot } from "./paths.js";

const VALID_MODES = new Set<PermissionMode>(PERMISSION_MODES.map((m) => m.id));

// 与 packages/protocol/permission.mjs#ISOLATED_SANDBOX_BACKENDS 保持单一语义对齐（显式不含 ssh/host）
export const ISOLATED_SANDBOX_BACKENDS = new Set([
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

const NON_ISOLATED_SANDBOX_BACKENDS = new Set(["ssh", "host"]);

const PLAN_READ_ONLY_TOOLS = new Set([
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

const MUTATING_SHELL_HINTS_RE =
  /\b(git\s+(add|commit|push|pull|merge|rebase|cherry-pick|reset|clean|checkout|restore|switch|stash|branch\s+-[dDmM]|tag\s+-[dD]|worktree\s+(add|remove|prune))|npm\s+(install|i|ci|uninstall|update|publish|run|exec)|pnpm\s+(add|install|remove|update)|yarn\s+(add|install|remove)|cargo\s+(add|install|build|run|test)|pip\s+(install|uninstall)|rm|del|rmdir|rd|mv|move|cp|copy|mkdir|touch|truncate|chmod|chown|sed\s+-i|tee)\b/i;

export interface PolicyModule {
  RISK: { LOW: string; MEDIUM: string; HIGH: string; BLOCKED: string };
  policyRuleVersion: (config: unknown) => string;
  validateToolInput: (
    toolName: string,
    input: unknown
  ) => { code: string; field?: string; message: string; retryable?: boolean } | null;
  classifyToolCall: (
    toolName: string,
    input: unknown,
    config: unknown,
    cwd: string
  ) => { risk: string; reason: string; approval: boolean; redactInput?: boolean };
  classifyBash: (
    command: string,
    options?: { allowlist?: boolean; extraCommands?: string[] }
  ) => { risk: string; reason: string };
  protectedShellWriteTarget: (command: string, patterns: unknown) => string | null;
  isOutsideWorkspace: (targetPath: string, cwd: string) => boolean;
}

export interface ToolPermissionEvaluation {
  allowed: boolean;
  decision: "allow" | "ask" | "deny";
  mode: PermissionMode;
  risk: string;
  reason: string;
  policyRuleVersion: string;
  sandboxed: boolean;
  redactInput?: boolean;
}

export function isValidPermissionMode(value: unknown): value is PermissionMode {
  return typeof value === "string" && VALID_MODES.has(value as PermissionMode);
}

export function getPermissionModeMeta(mode: PermissionMode): PermissionModeMeta {
  return PERMISSION_MODES.find((item) => item.id === mode) ?? PERMISSION_MODES[0];
}

/**
 * 检测当前是否运行在隔离沙箱（bwrap / container / microvm）中。
 * 宿主机环境恒返回 false，从而强制封锁 bypass 模式。
 */
export function detectSandboxEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  options: { platform?: NodeJS.Platform; fileExists?: (filePath: string) => boolean } = {}
): boolean {
  const explicit = env.EQUAXIS_SANDBOXED?.trim().toLowerCase();
  if (explicit === "0" || explicit === "false" || explicit === "no") return false;

  const backend = env.EQUAXIS_SANDBOX_BACKEND?.trim().toLowerCase();
  if (backend && NON_ISOLATED_SANDBOX_BACKENDS.has(backend)) return false;

  if (explicit === "1" || explicit === "true" || explicit === "yes") return true;

  if (backend && ISOLATED_SANDBOX_BACKENDS.has(backend)) return true;

  const containerEnv = env.container?.trim().toLowerCase();
  if (containerEnv && ISOLATED_SANDBOX_BACKENDS.has(containerEnv)) return true;

  if (env.KUBERNETES_SERVICE_HOST?.trim() || env.FIRECRACKER_VM?.trim()) {
    return true;
  }

  const platform = options.platform ?? process.platform;
  const exists = options.fileExists ?? fs.existsSync;
  if (platform === "linux") {
    try {
      if (exists("/.dockerenv") || exists("/run/.containerenv")) return true;
    } catch {
      // ignore
    }
  }

  return false;
}

export async function loadPolicyModule(repoRoot: string = resolveRepoRoot()): Promise<PolicyModule> {
  return await importRepoModule<PolicyModule>("src/policy.mjs", repoRoot);
}

/**
 * 将 6 档权限模式映射为 Equaxis Reliability 配置视图，用于计算 policyRuleVersion 与策略判断。
 */
export function projectReliabilityConfigForMode(
  baseReliabilityConfig: Record<string, unknown> = {},
  mode: PermissionMode,
  sandboxed: boolean
): Record<string, unknown> {
  const approval = ((baseReliabilityConfig.approval as Record<string, unknown>) ?? {});
  const base = {
    ...baseReliabilityConfig,
    approval: { ...approval }
  };

  switch (mode) {
    case "default":
      return {
        ...base,
        mode: "enforce",
        desktopPermissionMode: mode,
        approval: { ...base.approval, highRiskBash: true, writesOutsideWorkspace: true }
      };
    case "acceptEdits":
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
        desktopPermissionMode: mode,
        readOnly: true,
        approval: { ...base.approval, highRiskBash: true, writesOutsideWorkspace: true, externalEditPolicy: "deny" }
      };
    case "auto":
      return {
        ...base,
        mode: "enforce",
        desktopPermissionMode: mode,
        approval: { ...base.approval, highRiskBash: true, writesOutsideWorkspace: true }
      };
    case "dontAsk":
      return {
        ...base,
        mode: "enforce",
        desktopPermissionMode: mode,
        headlessStrict: true,
        approval: { ...base.approval, highRiskBash: true, writesOutsideWorkspace: true }
      };
    case "bypass":
      return {
        ...base,
        mode: sandboxed ? "audit" : "enforce",
        desktopPermissionMode: sandboxed ? "bypass" : "denied-bypass"
      };
  }
}

/**
 * 校验权限模式切换：非隔离沙箱（!sandboxed）强制禁止切换 bypass。
 */
export async function validatePermissionModeChange(params: {
  requestedMode: PermissionMode;
  currentMode?: PermissionMode;
  reliabilityConfig?: Record<string, unknown>;
  sandboxed?: boolean;
  repoRoot?: string;
}): Promise<PermissionCheckResult> {
  const policy = await loadPolicyModule(params.repoRoot);
  const sandboxed = params.sandboxed ?? detectSandboxEnvironment();
  const safeFallback: PermissionMode =
    params.currentMode && params.currentMode !== "bypass" ? params.currentMode : "default";

  if (!isValidPermissionMode(params.requestedMode)) {
    const projected = projectReliabilityConfigForMode(params.reliabilityConfig, safeFallback, sandboxed);
    return {
      ok: false,
      mode: safeFallback,
      reason: `Unsupported permission mode: ${String(params.requestedMode)}`,
      policyRuleVersion: policy.policyRuleVersion(projected),
      sandboxed
    };
  }

  if (params.requestedMode === "bypass" && !sandboxed) {
    const projected = projectReliabilityConfigForMode(params.reliabilityConfig, safeFallback, false);
    return {
      ok: false,
      mode: safeFallback,
      reason:
        "Bypass mode is forbidden on host: requires an isolated bwrap/container/os-sandbox (!sandboxed).",
      policyRuleVersion: policy.policyRuleVersion(projected),
      sandboxed: false
    };
  }

  const projected = projectReliabilityConfigForMode(
    params.reliabilityConfig,
    params.requestedMode,
    sandboxed
  );
  return {
    ok: true,
    mode: params.requestedMode,
    policyRuleVersion: policy.policyRuleVersion(projected),
    sandboxed
  };
}

/**
 * 基于 src/policy.mjs 对单次工具调用进行 6 档权限策略判定。
 */
export async function evaluateToolPermission(params: {
  mode: PermissionMode;
  toolName: string;
  input: Record<string, unknown>;
  reliabilityConfig: Record<string, unknown>;
  cwd: string;
  sandboxed?: boolean;
  repoRoot?: string;
}): Promise<ToolPermissionEvaluation> {
  const policy = await loadPolicyModule(params.repoRoot);
  const sandboxed = params.sandboxed ?? detectSandboxEnvironment();
  const projected = projectReliabilityConfigForMode(
    params.reliabilityConfig,
    isValidPermissionMode(params.mode) ? params.mode : "default",
    sandboxed
  );
  const ruleVersion = policy.policyRuleVersion(projected);

  if (!isValidPermissionMode(params.mode)) {
    return {
      allowed: false,
      decision: "deny",
      mode: "default",
      risk: policy.RISK.BLOCKED,
      reason: `Invalid permission mode "${String(params.mode)}" (fail-closed)`,
      policyRuleVersion: ruleVersion,
      sandboxed
    };
  }

  // 硬规则：非隔离沙箱强制禁止执行 bypass
  if (params.mode === "bypass" && !sandboxed) {
    return {
      allowed: false,
      decision: "deny",
      mode: params.mode,
      risk: policy.RISK.BLOCKED,
      reason:
        "Bypass mode execution denied: isolated sandbox (bwrap/container/os-sandbox) is required.",
      policyRuleVersion: ruleVersion,
      sandboxed: false
    };
  }

  const validationError = policy.validateToolInput(params.toolName, params.input);
  if (validationError) {
    return {
      allowed: false,
      decision: "deny",
      mode: params.mode,
      risk: policy.RISK.BLOCKED,
      reason: `Invalid input for ${params.toolName}: ${validationError.message}`,
      policyRuleVersion: ruleVersion,
      sandboxed
    };
  }

  const classification = policy.classifyToolCall(
    params.toolName,
    params.input,
    projected,
    params.cwd
  );

  if (params.mode === "bypass" && sandboxed) {
    if (classification.redactInput) {
      return {
        allowed: false,
        decision: "deny",
        mode: params.mode,
        risk: policy.RISK.BLOCKED,
        reason: classification.reason,
        policyRuleVersion: ruleVersion,
        sandboxed: true,
        redactInput: true
      };
    }
    return {
      allowed: true,
      decision: "allow",
      mode: params.mode,
      risk: classification.risk,
      reason: "Approved via bypass mode inside isolated sandbox",
      policyRuleVersion: ruleVersion,
      sandboxed: true
    };
  }

  // 除沙箱 bypass 外，所有模式均不得突破 Equaxis 硬底线（如受保护路径 .env/.git/、裸密钥）
  if (classification.risk === policy.RISK.BLOCKED) {
    return {
      allowed: false,
      decision: "deny",
      mode: params.mode,
      risk: classification.risk,
      reason: classification.reason,
      policyRuleVersion: ruleVersion,
      sandboxed,
      redactInput: classification.redactInput
    };
  }

  // Plan Mode：严格只读探索，拦截一切写入与变更命令
  if (params.mode === "plan") {
    if (params.toolName === "bash") {
      const command = String(params.input?.command ?? "");
      if (classification.risk !== policy.RISK.LOW || MUTATING_SHELL_HINTS_RE.test(command)) {
        return {
          allowed: false,
          decision: "deny",
          mode: params.mode,
          risk: policy.RISK.BLOCKED,
          reason: `Plan Mode read-only guard blocked non-read-only bash command (${classification.reason})`,
          policyRuleVersion: ruleVersion,
          sandboxed
        };
      }
      return {
        allowed: true,
        decision: "allow",
        mode: params.mode,
        risk: classification.risk,
        reason: "Read-only bash exploration allowed in Plan Mode",
        policyRuleVersion: ruleVersion,
        sandboxed
      };
    }

    const isReadOnlyAstRename = params.toolName === "ast_rename" && params.input?.apply !== true;
    const isReadOnlyMemory = params.toolName === "memory" && params.input?.command === "view";
    const isInMemoryLsp = params.toolName === "lsp_probe" && params.input?.mode !== "process";

    if (
      PLAN_READ_ONLY_TOOLS.has(params.toolName) ||
      isReadOnlyAstRename ||
      isReadOnlyMemory ||
      isInMemoryLsp
    ) {
      return {
        allowed: true,
        decision: "allow",
        mode: params.mode,
        risk: policy.RISK.LOW,
        reason: `Read-only tool "${params.toolName}" allowed in Plan Mode`,
        policyRuleVersion: ruleVersion,
        sandboxed
      };
    }

    return {
      allowed: false,
      decision: "deny",
      mode: params.mode,
      risk: policy.RISK.BLOCKED,
      reason: `Plan Mode is strictly read-only: "${params.toolName}" write/mutation is blocked`,
      policyRuleVersion: ruleVersion,
      sandboxed
    };
  }

  const isFileWriteTool =
    params.toolName === "write" ||
    params.toolName === "edit" ||
    (params.toolName === "ast_rename" && params.input?.apply === true);

  if (params.mode === "default") {
    if (isFileWriteTool || classification.approval || classification.risk === policy.RISK.HIGH) {
      return {
        allowed: false,
        decision: "ask",
        mode: params.mode,
        risk: classification.risk,
        reason: `Approval required in Default mode: ${classification.reason}`,
        policyRuleVersion: ruleVersion,
        sandboxed
      };
    }
    if (params.toolName === "bash" && classification.risk !== policy.RISK.LOW) {
      return {
        allowed: false,
        decision: "ask",
        mode: params.mode,
        risk: classification.risk,
        reason: `Approval required for non-allowlisted bash in Default mode: ${classification.reason}`,
        policyRuleVersion: ruleVersion,
        sandboxed
      };
    }
    return {
      allowed: true,
      decision: "allow",
      mode: params.mode,
      risk: classification.risk,
      reason: classification.reason,
      policyRuleVersion: ruleVersion,
      sandboxed
    };
  }

  if (params.mode === "acceptEdits") {
    if (isFileWriteTool && !classification.approval) {
      return {
        allowed: true,
        decision: "allow",
        mode: params.mode,
        risk: classification.risk,
        reason: "Workspace file edit auto-approved in Accept Edits mode",
        policyRuleVersion: ruleVersion,
        sandboxed
      };
    }
    if (classification.approval || classification.risk === policy.RISK.HIGH) {
      return {
        allowed: false,
        decision: "ask",
        mode: params.mode,
        risk: classification.risk,
        reason: `Approval required in Accept Edits mode: ${classification.reason}`,
        policyRuleVersion: ruleVersion,
        sandboxed
      };
    }
    return {
      allowed: true,
      decision: "allow",
      mode: params.mode,
      risk: classification.risk,
      reason: classification.reason,
      policyRuleVersion: ruleVersion,
      sandboxed
    };
  }

  if (params.mode === "auto") {
    if (classification.approval || classification.risk === policy.RISK.HIGH) {
      return {
        allowed: false,
        decision: "ask",
        mode: params.mode,
        risk: classification.risk,
        reason: `High-risk boundary in Auto mode: ${classification.reason}`,
        policyRuleVersion: ruleVersion,
        sandboxed
      };
    }
    return {
      allowed: true,
      decision: "allow",
      mode: params.mode,
      risk: classification.risk,
      reason: classification.reason,
      policyRuleVersion: ruleVersion,
      sandboxed
    };
  }

  // dontAsk: 无头严格模式，任何需要人工审批的操作全部直接拒绝
  if (classification.approval || classification.risk === policy.RISK.HIGH) {
    return {
      allowed: false,
      decision: "deny",
      mode: params.mode,
      risk: classification.risk,
      reason: `Don't Ask mode rejected interactive-approval operation: ${classification.reason}`,
      policyRuleVersion: ruleVersion,
      sandboxed
    };
  }

  return {
    allowed: true,
    decision: "allow",
    mode: params.mode,
    risk: classification.risk,
    reason: classification.reason,
    policyRuleVersion: ruleVersion,
    sandboxed
  };
}

/**
 * Plan Mode 只读探索约束提示词，发送给 Agent 时注入约束与计划产出结构。
 */
export function buildPlanModeSystemConstraint(): string {
  return [
    "<equaxis_plan_mode>",
    "You are currently in **Plan Mode** (strict read-only exploration).",
    "Rules:",
    "- Do NOT modify files, create files, delete files, install dependencies, or run mutating git/shell commands.",
    "- Only perform read-only inspection (reading files, searching symbols/code, checking git status/diff).",
    "- Produce a concise, concrete implementation plan specifying target files, step-by-step changes, edge cases, and verification commands.",
    "- Wait for explicit user confirmation before executing any modifications.",
    "</equaxis_plan_mode>"
  ].join("\n");
}

function safeCodeFence(snippet: string): string {
  const matches = snippet.match(/`+/g);
  const maxRun = matches ? Math.max(...matches.map((m) => m.length)) : 0;
  return "`".repeat(Math.max(3, maxRun + 1));
}

/**
 * 将用户在 Diff 视图中添加的行内评审评论格式化为结构化 Prompt 上下文。
 */
export function formatInlineReviewCommentsForPrompt(
  comments: readonly InlineReviewComment[] | undefined | null
): string {
  if (!Array.isArray(comments) || comments.length === 0) return "";

  const sorted = [...comments].sort((a, b) => {
    const fileCmp = String(a.filePath).localeCompare(String(b.filePath));
    if (fileCmp !== 0) return fileCmp;
    if (a.line !== b.line) return a.line - b.line;
    return (a.createdAt ?? 0) - (b.createdAt ?? 0);
  });

  const sections: string[] = [
    "## Inline Diff Review Comments",
    "Please address each inline review comment below accurately at its referenced file and line:"
  ];

  sorted.forEach((comment, idx) => {
    const sideLabel = comment.side === "old" ? "old" : "new";
    sections.push(`\n### ${idx + 1}. \`${comment.filePath}\` (${sideLabel}:L${comment.line})`);
    if (comment.codeSnippet && comment.codeSnippet.trim().length > 0) {
      const fence = safeCodeFence(comment.codeSnippet);
      sections.push(fence);
      sections.push(comment.codeSnippet.trimEnd());
      sections.push(fence);
    }
    sections.push(`Review comment: ${String(comment.body ?? "").trim()}`);
  });

  return sections.join("\n");
}
