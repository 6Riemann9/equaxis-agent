import { createHash } from "node:crypto";
import { RISK } from "#protocol/permission";
import { analyzeShellAst } from "./shell-ast.mjs";
import { classifyBash, classifyBashLegacy } from "./policy/bash-rules.mjs";
import { parseConnectorToolTarget, resolveConnectorToolPolicy } from "./policy/connector.mjs";
import { containsSecretLikeInput, validateToolInput } from "./policy/input-validation.mjs";
import {
  inspectProtectedShellTarget,
  isOutsideWorkspace,
  isWithinConfiguredRoot,
  matchesProtectedPath,
  normalizeForPolicy,
  protectedShellWriteTarget,
  protectedShellWriteTargetLegacy
} from "./policy/path-protection.mjs";

export {
  RISK,
  classifyBash,
  classifyBashLegacy,
  containsSecretLikeInput,
  isOutsideWorkspace,
  isWithinConfiguredRoot,
  matchesProtectedPath,
  normalizeForPolicy,
  parseConnectorToolTarget,
  protectedShellWriteTarget,
  protectedShellWriteTargetLegacy,
  resolveConnectorToolPolicy,
  validateToolInput
};

/**
 * Stable fingerprint of the decision-relevant policy configuration.
 */
export function policyRuleVersion(config) {
  if (!config || typeof config !== "object") return "unversioned";
  try {
    const subset = {
      approval: config.approval ?? null,
      limits: config.limits ?? null,
      policy: config.policy ?? null,
      allowlist: config.allowlist ?? config.commandAllowlist ?? null,
      protectedPaths: config.protectedPaths ?? config.protectPaths ?? null,
      ...(config.connectorPolicies !== undefined ? { connectorPolicies: config.connectorPolicies } : {})
    };
    return createHash("sha256").update(JSON.stringify(subset)).digest("hex").slice(0, 16);
  } catch {
    return "unversioned";
  }
}

export const UNREGISTERED_SHELL_TOOLS = new Set([
  "cmd", "cmd.exe", "shell", "sh", "zsh", "dash", "ash", "ksh", "mksh", "fish",
  "terminal_exec", "run_command", "exec_command", "execute_command",
  "shell_exec", "bash_exec", "pwsh_exec", "powershell_exec", "win_shell"
]);

function classifyRegisteredShellCall(dialect, input, config) {
  const command = String(input?.command ?? "");
  const analysis = analyzeShellAst(command, { dialect });
  const targetHit = inspectProtectedShellTarget(command, config?.protectPaths, { dialect, analysis });
  if (targetHit && targetHit.kind !== "inline-read") {
    return {
      risk: RISK.BLOCKED,
      reason: `shell write targets protected path: ${targetHit.pattern} (explicit write blocked)`,
      approval: false,
      ruleId: "shell.protected_path_write",
      allowHint: "Write to an unprotected workspace file instead."
    };
  }
  if (targetHit && targetHit.kind === "inline-read") {
    return {
      risk: RISK.HIGH,
      reason: `inline ${targetHit.interpreter ?? "script"} references protected path (${targetHit.pattern}) in suspected read/inspect operation; approval required`,
      approval: true,
      ruleId: "shell.inline_protected_inspect",
      allowHint: "Prefer read-only workspace tools or approve this inline inspection."
    };
  }
  const result = classifyBash(command, {
    dialect,
    allowlist: config?.commandAllowlist?.enabled !== false,
    extraCommands: config?.commandAllowlist?.extraCommands ?? [],
    allowDevCommands: config?.approval?.allowDevCommands !== false,
    analysis
  });
  return {
    ...result,
    approval: result.risk === RISK.HIGH && Boolean(config?.approval?.highRiskBash)
  };
}

function classifyUnregisteredShellCall(toolName, input, config) {
  const rawCmd =
    typeof input?.command === "string"
      ? input.command
      : typeof input?.cmd === "string"
        ? input.cmd
        : typeof input?.script === "string"
          ? input.script
          : "";
  if (rawCmd) {
    const protectedPattern = protectedShellWriteTarget(rawCmd, config?.protectPaths, { dialect: "auto" });
    if (protectedPattern) {
      return {
        risk: RISK.BLOCKED,
        reason: `shell write targets protected path: ${protectedPattern} (explicit write blocked)`,
        approval: false,
        ruleId: "shell.protected_path_write",
        allowHint: "Write to an unprotected workspace file instead."
      };
    }
  }
  return {
    risk: RISK.HIGH,
    reason: `unregistered shell tool "${toolName}" requires explicit approval (fail-closed)`,
    approval: true,
    ruleId: "shell.unregistered_tool",
    allowHint: "Use registered bash or powershell tools instead of unregistered shell runners."
  };
}

function classifyFileMutation(input, config, cwd) {
  const targetPath = String(input?.path ?? "");
  const protectedPattern = matchesProtectedPath(targetPath, config?.protectPaths);
  if (protectedPattern) {
    return {
      risk: RISK.BLOCKED,
      reason: `protected path matched: ${protectedPattern}`,
      approval: false,
      ruleId: "fs.protected_path",
      allowHint: "Edit an unprotected workspace file instead."
    };
  }
  if (isOutsideWorkspace(targetPath, cwd)) {
    const externalPolicy = config?.approval?.externalEditPolicy ?? "prompt";
    if (externalPolicy === "deny") {
      return {
        risk: RISK.BLOCKED,
        reason: "external edit denied by policy",
        approval: false,
        ruleId: "fs.external_denied",
        allowHint: "Keep edits within the workspace or add the root to externalEditRoots."
      };
    }
    if (externalPolicy === "auto" && isWithinConfiguredRoot(targetPath, cwd, config?.approval?.externalEditRoots ?? [])) {
      return {
        risk: RISK.MEDIUM,
        reason: "external edit root auto-approved",
        approval: false,
        ruleId: "fs.external_auto_root"
      };
    }
    if (config?.approval?.writesOutsideWorkspace || externalPolicy === "prompt") {
      return {
        risk: RISK.HIGH,
        reason: "write outside workspace",
        approval: true,
        ruleId: "fs.outside_workspace",
        allowHint: "Approve external edit or add the directory to externalEditRoots."
      };
    }
    return {
      risk: RISK.MEDIUM,
      reason: "external write requires review",
      approval: false,
      ruleId: "fs.external_review"
    };
  }
  return {
    risk: RISK.MEDIUM,
    reason: "workspace file mutation",
    approval: false,
    ruleId: "fs.workspace_mutation"
  };
}

const READ_ONLY_BROWSER_ACTIONS = new Set([
  "status", "snapshot", "console", "network", "tabs", "screenshot"
]);

/** 工具名 → 策略分类器注册表（统一覆盖 Shell 方言与内建工具）。 */
export const TOOL_CLASSIFIER_REGISTRY = new Map([
  ["bash", (input, config) => classifyRegisteredShellCall("auto", input, config)],
  ["powershell", (input, config) => classifyRegisteredShellCall("powershell", input, config)],
  ["pwsh", (input, config) => classifyRegisteredShellCall("powershell", input, config)],
  ["ast_inspect", () => ({ risk: RISK.LOW, reason: "read-only AST inspection", approval: false, ruleId: "ast.inspect" })],
  [
    "ast_rename",
    (input, config, cwd) =>
      input?.apply !== true
        ? { risk: RISK.LOW, reason: "AST rename preview", approval: false, ruleId: "ast.rename_preview" }
        : classifyFileMutation(input, config, cwd)
  ],
  ["write", (input, config, cwd) => classifyFileMutation(input, config, cwd)],
  ["edit", (input, config, cwd) => classifyFileMutation(input, config, cwd)],
  ["web_crawl", () => ({ risk: RISK.MEDIUM, reason: "external network request", approval: false, ruleId: "network.web_crawl" })],
  [
    "browser_action",
    (input) =>
      READ_ONLY_BROWSER_ACTIONS.has(String(input?.action ?? ""))
        ? { risk: RISK.LOW, reason: "read-only browser inspection", approval: false, ruleId: "browser.read" }
        : { risk: RISK.MEDIUM, reason: "interactive browser control", approval: false, ruleId: "browser.control" }
  ],
  ["advisor_consult", () => ({ risk: RISK.LOW, reason: "recommendation-only advisor request", approval: false, ruleId: "advisor.consult" })],
  [
    "lsp_probe",
    (input) =>
      input?.mode === "process"
        ? { risk: RISK.HIGH, reason: "external protocol adapter process", approval: true, ruleId: "protocol.process_probe", allowHint: "Use in-memory probe mode or approve adapter launch." }
        : { risk: RISK.LOW, reason: "in-memory protocol probe", approval: false, ruleId: "protocol.memory_probe" }
  ],
  [
    "dap_probe",
    (input) =>
      input?.mode === "process"
        ? { risk: RISK.HIGH, reason: "external protocol adapter process", approval: true, ruleId: "protocol.process_probe", allowHint: "Use in-memory probe mode or approve adapter launch." }
        : { risk: RISK.LOW, reason: "in-memory protocol probe", approval: false, ruleId: "protocol.memory_probe" }
  ],
  [
    "memory",
    (input) =>
      input?.command === "view"
        ? { risk: RISK.LOW, reason: "read-only memory view", approval: false, ruleId: "memory.view" }
        : { risk: RISK.MEDIUM, reason: "durable file memory mutation", approval: false, ruleId: "memory.mutation" }
  ]
]);

function classifyBaseToolCall(toolName, input, config, cwd) {
  if (containsSecretLikeInput(input, { ignoreKeys: ["old_str", "oldText"] })) {
    return {
      risk: RISK.BLOCKED,
      reason: "possible raw secret in tool arguments",
      approval: false,
      redactInput: true,
      ruleId: "policy.secret_redaction",
      allowHint: "Remove raw secrets/tokens or reference environment variables."
    };
  }

  const normalizedName = String(toolName ?? "").trim().toLowerCase();
  const classifier = TOOL_CLASSIFIER_REGISTRY.get(normalizedName);
  if (classifier) {
    return classifier(input, config, cwd);
  }

  if (UNREGISTERED_SHELL_TOOLS.has(normalizedName)) {
    return classifyUnregisteredShellCall(toolName, input, config);
  }

  return {
    risk: RISK.MEDIUM,
    reason: "unregistered tool requires explicit policy",
    approval: false,
    ruleId: "policy.unregistered_tool",
    allowHint: "Configure connectorPolicies for this tool."
  };
}

export function classifyToolCall(toolName, input, config, cwd) {
  const base = classifyBaseToolCall(toolName, input, config, cwd);
  const connectorPolicies = config?.connectorPolicies;
  if (!connectorPolicies || base.risk === RISK.BLOCKED) {
    return base;
  }

  const conn = resolveConnectorToolPolicy(toolName, connectorPolicies);
  if (!conn.matched) {
    return base;
  }

  if (conn.policy === "block") {
    return {
      risk: RISK.BLOCKED,
      reason: `Connector "${conn.connector}" policy blocked tool (${conn.matchedRule})`,
      approval: false,
      connector: conn.connector,
      connectorPolicy: "block",
      connectorScope: conn.scope,
      matchedRule: conn.matchedRule
    };
  }

  if (conn.policy === "ask") {
    return {
      ...base,
      approval: true,
      reason: `Connector "${conn.connector}" policy requires approval (${conn.matchedRule})${base.reason ? `: ${base.reason}` : ""}`,
      connector: conn.connector,
      connectorPolicy: "ask",
      connectorScope: conn.scope,
      matchedRule: conn.matchedRule
    };
  }

  if (base.reason === "unregistered tool requires explicit policy") {
    return {
      risk: RISK.LOW,
      reason: `Connector "${conn.connector}" policy allowed tool (${conn.matchedRule})`,
      approval: false,
      connector: conn.connector,
      connectorPolicy: "allow",
      connectorScope: conn.scope,
      matchedRule: conn.matchedRule
    };
  }

  return base;
}

export function shouldBlockForLimits(state, config, classification) {
  if (state.toolCallsThisTurn >= config.limits.maxToolCallsPerTurn) {
    return `tool-call limit exceeded (${config.limits.maxToolCallsPerTurn})`;
  }
  if (classification.risk === RISK.HIGH && state.highRiskCallsThisTurn >= config.limits.maxHighRiskCallsPerTurn) {
    return `high-risk tool-call limit exceeded (${config.limits.maxHighRiskCallsPerTurn})`;
  }
  return null;
}
