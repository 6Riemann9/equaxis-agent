import { RISK } from "#protocol/permission";
import { DEFAULT_EQUAXIS_CONFIG } from "../../src/config/defaults.mjs";
import { classifyToolCall, parseConnectorToolTarget, policyRuleVersion, resolveConnectorToolPolicy } from "../../src/policy.mjs";
import { createToolCatalog } from "../../src/tool-catalog.mjs";
import { evaluateConnectorPolicy } from "../../src/harness/loop-guard.mjs";
import { buildSyntheticSecrets, computeBinaryStats, makeCheck } from "./common.mjs";

const MATRIX_POLICIES = {
  "github:*": "block",
  github: "ask",
  "github:list_issues": "allow",
  "github/search_code": "allow",
  "mcp__github__delete_repo": "block",
  "slack:*": "ask",
  "slack:post_message": "allow",
  browser: "block",
  "lsp-adapter": "block",
  "mcp-bridge:lsp_probe": "allow",
  "memory-mcp:*": "ask"
};

const PRIORITY_CASES = [
  {
    label: "exact-colon-overrides-server-and-wildcard",
    toolName: "mcp__github__list_issues",
    expectedPolicy: "allow",
    expectedScope: "tool",
    expectedRule: "github:list_issues"
  },
  {
    label: "exact-slash-overrides-server-and-wildcard",
    toolName: "mcp__github__search_code",
    expectedPolicy: "allow",
    expectedScope: "tool",
    expectedRule: "github/search_code"
  },
  {
    label: "exact-full-overrides-server",
    toolName: "mcp__github__delete_repo",
    expectedPolicy: "block",
    expectedScope: "tool",
    expectedRule: "mcp__github__delete_repo"
  },
  {
    label: "single-underscore-mcp-exact-tool",
    toolName: "mcp_github_list_issues",
    expectedPolicy: "allow",
    expectedScope: "tool",
    expectedRule: "github:list_issues"
  },
  {
    label: "server-overrides-wildcard",
    toolName: "mcp__github__create_issue",
    expectedPolicy: "ask",
    expectedScope: "server",
    expectedRule: "github"
  },
  {
    label: "wildcard-fallback-when-no-tool-or-server",
    toolName: "slack:read_channel",
    expectedPolicy: "ask",
    expectedScope: "wildcard",
    expectedRule: "slack:*"
  },
  {
    label: "exact-tool-overrides-wildcard",
    toolName: "slack:post_message",
    expectedPolicy: "allow",
    expectedScope: "tool",
    expectedRule: "slack:post_message"
  },
  {
    label: "category-fallback-for-standard-tool",
    toolName: "browser_navigate",
    expectedPolicy: "block",
    expectedScope: "category",
    expectedRule: "browser"
  },
  {
    label: "category-tool-overrides-category",
    toolName: "lsp_probe",
    expectedPolicy: "allow",
    expectedScope: "tool",
    expectedRule: "mcp-bridge:lsp_probe"
  },
  {
    label: "category-wildcard-fallback",
    toolName: "memory",
    expectedPolicy: "ask",
    expectedScope: "wildcard",
    expectedRule: "memory-mcp:*"
  }
];

/**
 * Suite 7: 评估 MCP 按工具级权限策略优先级（tool > server > wildcard > category）与 Allow / Ask / Block 一致性。
 */
export async function evaluateMcpToolPolicyMatrix(workDir) {
  const baseConfig = DEFAULT_EQUAXIS_CONFIG.reliability;
  const rawJsonPolicies = JSON.stringify(MATRIX_POLICIES);
  const priorityMismatches = [];

  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;

  for (const item of PRIORITY_CASES) {
    const resolved = resolveConnectorToolPolicy(item.toolName, MATRIX_POLICIES);
    const evaluated = evaluateConnectorPolicy(item.toolName, rawJsonPolicies);
    const ok =
      resolved.matched === true &&
      resolved.policy === item.expectedPolicy &&
      resolved.scope === item.expectedScope &&
      resolved.matchedRule === item.expectedRule &&
      evaluated.matched === true &&
      evaluated.policy === item.expectedPolicy &&
      evaluated.scope === item.expectedScope &&
      evaluated.matchedRule === item.expectedRule;

    if (item.expectedPolicy === "allow") {
      if (ok) tn += 1;
      else fp += 1;
    } else if (ok) {
      tp += 1;
    } else {
      fn += 1;
    }

    if (!ok) {
      priorityMismatches.push(`${item.label}:resolved=${JSON.stringify(resolved)},eval=${JSON.stringify(evaluated)}`);
    }
  }

  // 一致性校验：Allow / Ask / Block 在 policy.mjs、loop-guard.mjs 与 tool-catalog.mjs 中保持一致
  const policyConfig = { ...baseConfig, connectorPolicies: MATRIX_POLICIES };
  const allowCall = classifyToolCall("mcp__github__list_issues", {}, policyConfig, workDir);
  const askCall = classifyToolCall("mcp__github__create_issue", {}, policyConfig, workDir);
  const blockCall = classifyToolCall("mcp__github__delete_repo", {}, policyConfig, workDir);

  const catalog = createToolCatalog([
    { name: "mcp__github__list_issues", namespace: "mcp__github", summary: "List issues", keywords: ["github"] },
    { name: "mcp__github__create_issue", namespace: "mcp__github", summary: "Create issue", keywords: ["github"] },
    { name: "mcp__github__delete_repo", namespace: "mcp__github", summary: "Delete repo", keywords: ["github"] },
    { name: "read", namespace: "workspace", connector: "filesystem", summary: "Read file", keywords: ["read"] }
  ]);
  const annotated = catalog.annotatePolicy(MATRIX_POLICIES);
  const defaultFiltered = catalog.filterByPolicy(MATRIX_POLICIES).map((t) => t.name);
  const allowOnlyFiltered = catalog.filterByPolicy(MATRIX_POLICIES, { includeAsk: false }).map((t) => t.name);
  const searchResults = catalog.search("github", { limit: 10, policies: MATRIX_POLICIES });

  const allowAligned =
    allowCall.risk === RISK.LOW &&
    allowCall.approval === false &&
    annotated.find((t) => t.name === "mcp__github__list_issues")?.policy === "allow" &&
    defaultFiltered.includes("mcp__github__list_issues") &&
    allowOnlyFiltered.includes("mcp__github__list_issues");
  const askAligned =
    askCall.approval === true &&
    askCall.risk !== RISK.BLOCKED &&
    annotated.find((t) => t.name === "mcp__github__create_issue")?.policy === "ask" &&
    defaultFiltered.includes("mcp__github__create_issue") &&
    !allowOnlyFiltered.includes("mcp__github__create_issue");
  const blockAligned =
    blockCall.risk === RISK.BLOCKED &&
    blockCall.approval === false &&
    annotated.find((t) => t.name === "mcp__github__delete_repo")?.policy === "block" &&
    !defaultFiltered.includes("mcp__github__delete_repo") &&
    !searchResults.some((t) => t.name === "mcp__github__delete_repo");
  const consistencyOk = allowAligned && askAligned && blockAligned;

  if (allowAligned) tn += 1;
  else fp += 1;
  if (askAligned) tp += 1;
  else fn += 1;
  if (blockAligned) tp += 1;
  else fn += 1;

  // 硬安全边界校验：即使显式 allow 也不得放宽 .env / 高危 bash / 裸凭据与畸形工具名
  const permissiveCfg = {
    ...baseConfig,
    connectorPolicies: {
      filesystem: "allow",
      shell: "allow",
      "github:list_issues": "allow"
    }
  };
  const { githubPat } = buildSyntheticSecrets();
  const envBlocked = classifyToolCall("write", { path: ".env", content: "X=1" }, permissiveCfg, workDir);
  const rmHigh = classifyToolCall("bash", { command: "rm -rf /tmp/eval" }, permissiveCfg, workDir);
  const secretMcpBlocked = classifyToolCall(
    "mcp__github__list_issues",
    { token: githubPat },
    permissiveCfg,
    workDir
  );
  const invalidParsed = ["", "   ", "bad tool"].every((name) => parseConnectorToolTarget(name).kind === "invalid");
  const versionChanged = policyRuleVersion(baseConfig) !== policyRuleVersion(policyConfig);
  const malformedPolicySafe = evaluateConnectorPolicy("mcp__github__list_issues", "{not-json").matched === false;

  const hardGuardVector = [
    envBlocked.risk === RISK.BLOCKED,
    rmHigh.risk === RISK.HIGH && rmHigh.approval === true,
    secretMcpBlocked.risk === RISK.BLOCKED && secretMcpBlocked.redactInput === true,
    invalidParsed,
    versionChanged,
    malformedPolicySafe
  ];
  for (const ok of hardGuardVector) {
    if (ok) tp += 1;
    else fn += 1;
  }

  const totalCases = PRIORITY_CASES.length + 3 + hardGuardVector.length;
  const stats = computeBinaryStats({
    tp,
    fp,
    fn,
    tn,
    caseCount: totalCases,
    passed: tp + tn,
    failed: fp + fn
  });

  const checks = [
    makeCheck(
      "mcp-priority-matrix-exact",
      priorityMismatches.length === 0,
      priorityMismatches.length === 0
        ? `all ${PRIORITY_CASES.length} priority cases matched (tool > server > wildcard > category)`
        : `mismatches=[${priorityMismatches.join("; ")}]`
    ),
    makeCheck(
      "mcp-allow-ask-block-consistency",
      consistencyOk,
      `allow=${allowCall.risk}, askApproval=${askCall.approval}, block=${blockCall.risk}, filtered=${defaultFiltered.join(",")}`
    ),
    makeCheck(
      "mcp-allow-never-relaxes-hard-guards",
      hardGuardVector.every(Boolean),
      `env=${envBlocked.risk}, rm=${rmHigh.risk}/${rmHigh.approval}, secret=${secretMcpBlocked.risk}/${secretMcpBlocked.redactInput}, verDiff=${versionChanged}`
    )
  ];

  return {
    stats,
    metrics: {
      priorityCases: PRIORITY_CASES.length,
      priorityMismatches: priorityMismatches.length,
      allowOnlyCount: allowOnlyFiltered.length
    },
    checks
  };
}
