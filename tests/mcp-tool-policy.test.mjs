import test from "node:test";
import assert from "node:assert/strict";
import {
  RISK,
  classifyToolCall,
  parseConnectorToolTarget,
  policyRuleVersion,
  resolveConnectorToolPolicy
} from "../src/policy.mjs";
import { createToolCatalog, defaultToolCatalog } from "../src/tool-catalog.mjs";
import { evaluateConnectorPolicy } from "../src/harness/loop-guard.mjs";

const BASE_CONFIG = {
  protectPaths: [".env", "*.pem", ".git/"],
  approval: {
    highRiskBash: true,
    writesOutsideWorkspace: false,
    externalEditPolicy: "prompt",
    externalEditRoots: []
  },
  commandAllowlist: { enabled: true, extraCommands: [] },
  limits: { maxToolCallsPerTurn: 5, maxHighRiskCallsPerTurn: 1 }
};

test("parseConnectorToolTarget 解析标准工具名与多形态 MCP 工具名", () => {
  const std = parseConnectorToolTarget("read");
  assert.equal(std.kind, "standard");
  assert.equal(std.format, "standard");
  assert.equal(std.server, null);
  assert.equal(std.tool, "read");
  assert.equal(std.isWildcard, false);

  const mcpDouble = parseConnectorToolTarget("mcp__github__create_issue");
  assert.equal(mcpDouble.kind, "mcp");
  assert.equal(mcpDouble.format, "mcp-double");
  assert.equal(mcpDouble.server, "github");
  assert.equal(mcpDouble.tool, "create_issue");
  assert.equal(mcpDouble.isWildcard, false);

  const mcpSingle = parseConnectorToolTarget("mcp_github_create_issue");
  assert.equal(mcpSingle.kind, "mcp");
  assert.equal(mcpSingle.format, "mcp-single");
  assert.equal(mcpSingle.server, "github");
  assert.equal(mcpSingle.tool, "create_issue");
  assert.ok(mcpSingle.candidates.some((c) => c.server === "github" && c.tool === "create_issue"));

  const colon = parseConnectorToolTarget("github:create_issue");
  assert.equal(colon.kind, "mcp");
  assert.equal(colon.format, "colon");
  assert.equal(colon.server, "github");
  assert.equal(colon.tool, "create_issue");

  const slash = parseConnectorToolTarget("github/create_issue");
  assert.equal(slash.kind, "mcp");
  assert.equal(slash.format, "slash");
  assert.equal(slash.server, "github");
  assert.equal(slash.tool, "create_issue");

  const wildcard = parseConnectorToolTarget("github:*");
  assert.equal(wildcard.kind, "wildcard");
  assert.equal(wildcard.server, "github");
  assert.equal(wildcard.tool, "*");
  assert.equal(wildcard.isWildcard, true);

  for (const invalid of ["", "   ", null, undefined, "bad tool"]) {
    assert.equal(parseConnectorToolTarget(invalid).kind, "invalid");
  }
});

test("resolveConnectorToolPolicy 严格执行 精确工具 > Server > 通配符 > 类别兜底 优先级", () => {
  // 1) 精确工具规则覆盖 Server 规则与通配符规则
  const allLayers = {
    "github:*": "block",
    github: "ask",
    "github:create_issue": "allow",
    "github/list_issues": "block",
    "mcp__github__delete_repo": "block"
  };

  const exactColon = resolveConnectorToolPolicy("mcp__github__create_issue", allLayers);
  assert.deepEqual(exactColon, {
    matched: true,
    connector: "github",
    policy: "allow",
    scope: "tool",
    matchedRule: "github:create_issue"
  });

  const exactSlash = resolveConnectorToolPolicy("mcp__github__list_issues", allLayers);
  assert.deepEqual(exactSlash, {
    matched: true,
    connector: "github",
    policy: "block",
    scope: "tool",
    matchedRule: "github/list_issues"
  });

  const exactFull = resolveConnectorToolPolicy("mcp__github__delete_repo", allLayers);
  assert.deepEqual(exactFull, {
    matched: true,
    connector: "github",
    policy: "block",
    scope: "tool",
    matchedRule: "mcp__github__delete_repo"
  });

  // 2) Server 级规则覆盖通配符规则
  const serverWin = resolveConnectorToolPolicy("mcp__github__get_pr", allLayers);
  assert.deepEqual(serverWin, {
    matched: true,
    connector: "github",
    policy: "ask",
    scope: "server",
    matchedRule: "github"
  });

  // 3) 仅配置通配符规则时回落至 <server>:*
  const wildcardOnly = resolveConnectorToolPolicy("mcp__github__get_pr", {
    "github:*": "block"
  });
  assert.deepEqual(wildcardOnly, {
    matched: true,
    connector: "github",
    policy: "block",
    scope: "wildcard",
    matchedRule: "github:*"
  });

  // 4) 单下划线 MCP 工具名也遵循精确工具 > Server > 通配符
  assert.deepEqual(
    resolveConnectorToolPolicy("mcp_github_create_issue", {
      github: "block",
      "github:create_issue": "allow"
    }),
    {
      matched: true,
      connector: "github",
      policy: "allow",
      scope: "tool",
      matchedRule: "github:create_issue"
    }
  );
  assert.deepEqual(
    resolveConnectorToolPolicy("mcp_custom_srv_run", [{ id: "custom_srv", policy: "ask" }]),
    {
      matched: true,
      connector: "custom_srv",
      policy: "ask",
      scope: "server",
      matchedRule: "custom_srv"
    }
  );

  // 5) 类别映射兜底与标准工具 <category>:<tool> 细粒度覆写
  assert.deepEqual(resolveConnectorToolPolicy("browser_navigate", { browser: "block" }), {
    matched: true,
    connector: "browser",
    policy: "block",
    scope: "category",
    matchedRule: "browser"
  });
  assert.deepEqual(
    resolveConnectorToolPolicy("lsp_probe", {
      "lsp-adapter": "block",
      "mcp-bridge:lsp_probe": "allow"
    }),
    {
      matched: true,
      connector: "mcp-bridge",
      policy: "allow",
      scope: "tool",
      matchedRule: "mcp-bridge:lsp_probe"
    }
  );
  assert.deepEqual(resolveConnectorToolPolicy("web_crawl", { "web-crawler:*": "ask" }), {
    matched: true,
    connector: "web-crawler",
    policy: "ask",
    scope: "wildcard",
    matchedRule: "web-crawler:*"
  });
});

test("classifyToolCall 可选支持 config.connectorPolicies 且不放宽硬安全边界", () => {
  // 未传 connectorPolicies 时保持既有未注册工具默认行为
  const withoutPolicies = classifyToolCall("mcp__github__list_issues", {}, BASE_CONFIG, "/tmp/ws");
  assert.equal(withoutPolicies.risk, RISK.MEDIUM);
  assert.match(withoutPolicies.reason, /unregistered tool/);

  const cfg = {
    ...BASE_CONFIG,
    connectorPolicies: {
      github: "ask",
      "github:list_issues": "allow",
      "github:delete_repo": "block",
      filesystem: "allow",
      shell: "allow"
    }
  };

  assert.notEqual(policyRuleVersion(BASE_CONFIG), policyRuleVersion(cfg));

  const allowedMcp = classifyToolCall("mcp__github__list_issues", {}, cfg, "/tmp/ws");
  assert.equal(allowedMcp.risk, RISK.LOW);
  assert.equal(allowedMcp.approval, false);

  const askMcp = classifyToolCall("mcp__github__create_issue", {}, cfg, "/tmp/ws");
  assert.equal(askMcp.approval, true);

  const blockedMcp = classifyToolCall("mcp__github__delete_repo", {}, cfg, "/tmp/ws");
  assert.equal(blockedMcp.risk, RISK.BLOCKED);
  assert.equal(blockedMcp.approval, false);

  // allow 不得绕过受保护路径、高风险 Bash 或原始密钥拦截
  const envBlocked = classifyToolCall("write", { path: ".env", content: "A=1" }, cfg, "/tmp/ws");
  assert.equal(envBlocked.risk, RISK.BLOCKED);

  const rmHigh = classifyToolCall("bash", { command: "rm -rf /tmp/x" }, cfg, "/tmp/ws");
  assert.equal(rmHigh.risk, RISK.HIGH);
  assert.equal(rmHigh.approval, true);

  const secretToken = "gh" + "p_" + "x".repeat(24);
  const secretBlocked = classifyToolCall(
    "mcp__github__list_issues",
    { token: secretToken },
    cfg,
    "/tmp/ws"
  );
  assert.equal(secretBlocked.risk, RISK.BLOCKED);
  assert.equal(secretBlocked.redactInput, true);
});

test("createToolCatalog 支持 connector/server 元数据、策略标记与按策略过滤", () => {
  const catalog = createToolCatalog([
    {
      name: "mcp__github__list_issues",
      namespace: "mcp__github",
      summary: "List GitHub repository issues.",
      keywords: ["github", "issue"]
    },
    {
      name: "mcp__github__delete_repo",
      namespace: "mcp__github",
      summary: "Delete a GitHub repository.",
      keywords: ["github", "delete"],
      server: "github",
      connector: "github"
    },
    {
      name: "create_pr",
      namespace: "scm",
      summary: "Open a pull request.",
      keywords: ["pr"],
      server: "github"
    },
    {
      name: "read",
      namespace: "workspace",
      summary: "Read file.",
      keywords: ["read"],
      connector: "filesystem"
    }
  ]);

  const policies = {
    github: "ask",
    "github:list_issues": "allow",
    "github:delete_repo": "block",
    filesystem: "allow"
  };

  const annotated = catalog.annotatePolicy(policies);
  assert.equal(annotated.find((t) => t.name === "mcp__github__list_issues")?.policy, "allow");
  assert.equal(annotated.find((t) => t.name === "mcp__github__delete_repo")?.policy, "block");
  assert.equal(annotated.find((t) => t.name === "mcp__github__delete_repo")?.policyScope, "tool");
  assert.equal(annotated.find((t) => t.name === "create_pr")?.policy, "ask");
  assert.equal(annotated.find((t) => t.name === "create_pr")?.policyScope, "server");

  // 默认 filterByPolicy 剔除 block 工具
  const allowedOrAsk = catalog.filterByPolicy(policies);
  assert.deepEqual(
    allowedOrAsk.map((t) => t.name),
    ["mcp__github__list_issues", "create_pr", "read"]
  );

  // includeAsk: false 仅保留 allow
  const allowOnly = catalog.filterByPolicy(policies, { includeAsk: false });
  assert.deepEqual(
    allowOnly.map((t) => t.name),
    ["mcp__github__list_issues", "read"]
  );

  // search 支持传入 policies 自动过滤 block 工具，不传时保持原样兼容
  const unfilteredSearch = catalog.search("github", { limit: 10 });
  assert.ok(unfilteredSearch.some((t) => t.name === "mcp__github__delete_repo"));
  const filteredSearch = catalog.search("github", { limit: 10, policies });
  assert.equal(filteredSearch.some((t) => t.name === "mcp__github__delete_repo"), false);
  assert.ok(filteredSearch.some((t) => t.name === "mcp__github__list_issues" && t.policy === "allow"));

  // defaultToolCatalog 保持向后兼容
  assert.ok(defaultToolCatalog.filterByPolicy({ "web-crawler": "block" }).every((t) => t.name !== "web_crawl"));
});

test("evaluateConnectorPolicy 复用优先级策略并暴露 scope/matchedRule 元数据", () => {
  const rawPolicies = JSON.stringify({
    "github:*": "block",
    github: "ask",
    "github:create_issue": "allow",
    browser: "block"
  });

  const toolHit = evaluateConnectorPolicy("mcp__github__create_issue", rawPolicies);
  assert.equal(toolHit.matched, true);
  assert.equal(toolHit.connector, "github");
  assert.equal(toolHit.policy, "allow");
  assert.equal(toolHit.scope, "tool");
  assert.equal(toolHit.matchedRule, "github:create_issue");

  const srvHit = evaluateConnectorPolicy("mcp__github__search_code", rawPolicies);
  assert.equal(srvHit.matched, true);
  assert.equal(srvHit.policy, "ask");
  assert.equal(srvHit.scope, "server");
  assert.equal(srvHit.matchedRule, "github");

  const catHit = evaluateConnectorPolicy("browser_navigate", rawPolicies);
  assert.deepEqual(catHit, { matched: true, connector: "browser", policy: "block" });
  assert.equal(catHit.scope, "category");
  assert.equal(catHit.matchedRule, "browser");

  const wildHit = evaluateConnectorPolicy("slack:post_message", JSON.stringify({ "slack:*": "block" }));
  assert.equal(wildHit.matched, true);
  assert.equal(wildHit.connector, "slack");
  assert.equal(wildHit.policy, "block");
  assert.equal(wildHit.scope, "wildcard");
  assert.equal(wildHit.matchedRule, "slack:*");

  assert.deepEqual(evaluateConnectorPolicy("unknown_tool", rawPolicies), { matched: false });
  assert.deepEqual(evaluateConnectorPolicy("mcp__github__create_issue", "{bad-json"), {
    matched: false
  });
});
