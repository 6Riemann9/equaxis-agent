import path from "node:path";
import { createHash } from "node:crypto";
import { validateMemoryCommandInput } from "#protocol/memory-port";
import { resolveSafeRealPath } from "#protocol/path-safety";
import { RISK } from "#protocol/permission";
import { containsSecretInValue } from "#protocol/secrets";
import { analyzeShellAst, normalizeCommandBasename } from "./shell-ast.mjs";
import { classifyAllowlistCommand, isAllowlistedCommand, isAllowlistedCommandLegacy } from "./shell-allowlist.mjs";

export { RISK };

/**
 * Stable fingerprint of the decision-relevant policy configuration.
 *
 * GUIDE (arXiv 2608.12133) keeps a versioned rule store so every validation
 * decision is traceable to the exact rule set that produced it. Policy
 * decisions recorded by the harness carry this fingerprint; when rules
 * change, old audit entries remain attributable to the rule version in force
 * at decision time. Unserializable config degrades to a constant marker.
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

const VALID_CONNECTOR_POLICIES = new Set(["allow", "ask", "block"]);

/**
 * 解析工具名称中的连接器 / MCP 目标信息。
 * 支持识别标准工具名、`mcp__<server>__<tool>`、`mcp_<server>_<tool>`、`<server>:<tool>`、`<server>/<tool>`。
 *
 * @param {string} toolName
 * @returns {{
 *   raw: string;
 *   normalized: string;
 *   kind: "mcp" | "wildcard" | "standard" | "invalid";
 *   format: "mcp-double" | "mcp-single" | "colon" | "slash" | "standard" | "invalid";
 *   server: string | null;
 *   tool: string | null;
 *   isWildcard: boolean;
 *   serverCandidates: string[];
 *   candidates: Array<{ server: string; tool: string }>;
 * }}
 */
export function parseConnectorToolTarget(toolName) {
  const raw = typeof toolName === "string" ? toolName.trim() : "";
  if (!raw || /[\s\u0000-\u001f\u007f]/.test(raw)) {
    return {
      raw: "",
      normalized: "",
      kind: "invalid",
      format: "invalid",
      server: null,
      tool: null,
      isWildcard: false,
      serverCandidates: [],
      candidates: []
    };
  }

  const normalized = raw.toLowerCase();

  // 1) mcp__<server>__<tool>
  if (normalized.startsWith("mcp__")) {
    const rest = raw.slice(5);
    const sep = rest.indexOf("__");
    if (sep > 0 && sep + 2 < rest.length) {
      const server = rest.slice(0, sep);
      const tool = rest.slice(sep + 2);
      const isWildcard = tool === "*";
      return {
        raw,
        normalized,
        kind: isWildcard ? "wildcard" : "mcp",
        format: "mcp-double",
        server,
        tool,
        isWildcard,
        serverCandidates: [server],
        candidates: [{ server, tool }]
      };
    }
  }

  // 2) <server>:<tool>（含 <server>:* 通配）
  const colonIdx = raw.indexOf(":");
  if (colonIdx > 0 && colonIdx + 1 < raw.length && !raw.slice(0, colonIdx).includes("/")) {
    const server = raw.slice(0, colonIdx);
    const tool = raw.slice(colonIdx + 1);
    const isWildcard = tool === "*";
    return {
      raw,
      normalized,
      kind: isWildcard ? "wildcard" : "mcp",
      format: "colon",
      server,
      tool,
      isWildcard,
      serverCandidates: [server],
      candidates: [{ server, tool }]
    };
  }

  // 3) <server>/<tool>
  const slashIdx = raw.indexOf("/");
  if (slashIdx > 0 && slashIdx + 1 < raw.length && !raw.slice(0, slashIdx).includes(":")) {
    const server = raw.slice(0, slashIdx);
    const tool = raw.slice(slashIdx + 1);
    const isWildcard = tool === "*";
    return {
      raw,
      normalized,
      kind: isWildcard ? "wildcard" : "mcp",
      format: "slash",
      server,
      tool,
      isWildcard,
      serverCandidates: [server],
      candidates: [{ server, tool }]
    };
  }

  // 4) mcp_<server>_<tool>（单下划线需枚举全部切分点，兼容 server 或 tool 含下划线）
  if (normalized.startsWith("mcp_")) {
    const rest = raw.slice(4);
    const firstSep = rest.indexOf("_");
    if (firstSep > 0 && firstSep + 1 < rest.length) {
      /** @type {Array<{ server: string; tool: string }>} */
      const candidates = [];
      /** @type {string[]} */
      const serverCandidates = [];
      for (let idx = rest.lastIndexOf("_"); idx > 0; idx = rest.lastIndexOf("_", idx - 1)) {
        const srv = rest.slice(0, idx);
        const tl = rest.slice(idx + 1);
        if (srv && tl) {
          candidates.push({ server: srv, tool: tl });
          serverCandidates.push(srv);
        }
      }
      const server = rest.slice(0, firstSep);
      const tool = rest.slice(firstSep + 1);
      const isWildcard = tool === "*";
      return {
        raw,
        normalized,
        kind: isWildcard ? "wildcard" : "mcp",
        format: "mcp-single",
        server,
        tool,
        isWildcard,
        serverCandidates,
        candidates
      };
    }
  }

  // 5) 标准工具名
  return {
    raw,
    normalized,
    kind: "standard",
    format: "standard",
    server: null,
    tool: raw,
    isWildcard: false,
    serverCandidates: [],
    candidates: []
  };
}

/**
 * 将策略输入（JSON 字符串、Record、Array<{id,policy}> 或 Map）规范化为小写键查找表。
 *
 * @param {unknown} policies
 * @returns {Map<string, { rule: string; policy: "allow" | "ask" | "block" }>}
 */
function normalizeConnectorPolicies(policies) {
  /** @type {Map<string, { rule: string; policy: "allow" | "ask" | "block" }>} */
  const map = new Map();
  if (!policies) return map;

  let source = policies;
  if (typeof source === "string") {
    const trimmed = source.trim();
    if (!trimmed) return map;
    try {
      source = JSON.parse(trimmed);
    } catch {
      return map;
    }
  }

  const addEntry = (rawKey, rawPolicy) => {
    const key = typeof rawKey === "string" ? rawKey.trim() : "";
    const policy = typeof rawPolicy === "string" ? rawPolicy.trim().toLowerCase() : "";
    if (!key || !VALID_CONNECTOR_POLICIES.has(policy)) return;
    map.set(key.toLowerCase(), {
      rule: key,
      policy: /** @type {"allow" | "ask" | "block"} */ (policy)
    });
  };

  if (source instanceof Map) {
    for (const [k, v] of source.entries()) {
      if (v && typeof v === "object") {
        addEntry(v.connector ?? v.rule ?? k, v.policy);
      } else {
        addEntry(k, v);
      }
    }
    return map;
  }

  if (Array.isArray(source)) {
    for (const item of source) {
      if (item && typeof item === "object") {
        addEntry(item.id ?? item.connector, item.policy);
      }
    }
    return map;
  }

  if (typeof source === "object") {
    for (const [key, val] of Object.entries(source)) {
      addEntry(key, val);
    }
  }

  return map;
}

/**
 * 获取标准工具名对应的传统类别连接器候选列表。
 *
 * @param {string} lowerToolName
 * @returns {string[]}
 */
function getConnectorCategoryCandidates(lowerToolName) {
  /** @type {string[]} */
  const candidates = [];
  if (lowerToolName.startsWith("web_search")) {
    candidates.push("search", "firecrawl", "browser");
  } else if (lowerToolName === "web_crawl" || lowerToolName === "web_fetch") {
    candidates.push("web-crawler", "browser", "search", "firecrawl");
  } else if (lowerToolName.startsWith("web_")) {
    candidates.push("browser", "search", "firecrawl");
  } else if (
    lowerToolName === "browser" ||
    lowerToolName.startsWith("browser_") ||
    lowerToolName.startsWith("playwright_")
  ) {
    candidates.push("browser");
  } else if (lowerToolName.startsWith("firecrawl")) {
    candidates.push("firecrawl", "search");
  } else if (lowerToolName.startsWith("fetch")) {
    candidates.push("search", "firecrawl");
  } else if (lowerToolName === "read" || lowerToolName === "write" || lowerToolName === "edit") {
    candidates.push("filesystem");
  } else if (lowerToolName === "bash" || lowerToolName === "powershell" || lowerToolName === "pwsh") {
    candidates.push("shell");
  } else if (lowerToolName.startsWith("github") || lowerToolName.startsWith("gh_")) {
    candidates.push("github");
  } else if (lowerToolName.startsWith("lsp")) {
    candidates.push("lsp-adapter", "mcp-bridge", "lsp");
  } else if (lowerToolName.startsWith("dap")) {
    candidates.push("dap-adapter", "mcp-bridge", "dap");
  } else if (lowerToolName.startsWith("advisor")) {
    candidates.push("mcp-bridge", "advisor");
  } else if (lowerToolName === "memory" || lowerToolName.startsWith("memory_")) {
    candidates.push("memory-mcp", "memory");
  } else if (lowerToolName.startsWith("companion_")) {
    candidates.push("companion");
  }
  return candidates;
}

/**
 * 解析工具调用命中的连接器/MCP 策略。
 * 严格优先级：
 *   1. 精确工具级规则（完整工具名 / `<server>:<tool>` / `<server>/<tool>`）
 *   2. Server 级规则（`<server>`）
 *   3. Server 通配符规则（`<server>:*`）
 *   4. 原有类别映射与下划线前缀兜底
 *
 * @param {string} toolName
 * @param {unknown} policies
 * @returns {{
 *   matched: boolean;
 *   connector?: string;
 *   policy?: "allow" | "ask" | "block";
 *   scope?: "tool" | "server" | "wildcard" | "category";
 *   matchedRule?: string;
 * }}
 */
export function resolveConnectorToolPolicy(toolName, policies) {
  const target = parseConnectorToolTarget(toolName);
  const policyMap = normalizeConnectorPolicies(policies);
  if (!target.raw || policyMap.size === 0) return { matched: false };

  const categoryCandidates = getConnectorCategoryCandidates(target.normalized);

  // 1. 精确工具级规则（通配符目标跳过此层，交由 Server / 通配符层级匹配）
  if (!target.isWildcard) {
    const fullMatch = policyMap.get(target.normalized);
    if (fullMatch) {
      return {
        matched: true,
        connector: target.server ?? fullMatch.rule,
        policy: fullMatch.policy,
        scope: "tool",
        matchedRule: fullMatch.rule
      };
    }

    for (const cand of target.candidates) {
      const s = cand.server.toLowerCase();
      const t = cand.tool.toLowerCase();
      const toolRules = [
        `${s}:${t}`,
        `${s}/${t}`,
        `mcp__${s}__${t}`,
        `mcp_${s}_${t}`
      ];
      for (const candidateKey of toolRules) {
        const entry = policyMap.get(candidateKey);
        if (entry) {
          return {
            matched: true,
            connector: cand.server,
            policy: entry.policy,
            scope: "tool",
            matchedRule: entry.rule
          };
        }
      }
    }

    // 标准工具名支持通过 `<category>:<tool>` / `<category>/<tool>` 配置细粒度覆写
    if (target.candidates.length === 0) {
      for (const cat of categoryCandidates) {
        const catToolEntry =
          policyMap.get(`${cat}:${target.normalized}`) ??
          policyMap.get(`${cat}/${target.normalized}`);
        if (catToolEntry) {
          return {
            matched: true,
            connector: cat,
            policy: catToolEntry.policy,
            scope: "tool",
            matchedRule: catToolEntry.rule
          };
        }
      }
    }
  }

  // 2. Server 级规则（`<server>`）
  for (const srv of target.serverCandidates) {
    const entry = policyMap.get(srv.toLowerCase());
    if (entry) {
      return {
        matched: true,
        connector: entry.rule,
        policy: entry.policy,
        scope: "server",
        matchedRule: entry.rule
      };
    }
  }

  // 3. Server 通配符规则（`<server>:*` / `<server>/*`）
  for (const srv of target.serverCandidates) {
    const srvLower = srv.toLowerCase();
    const entry = policyMap.get(`${srvLower}:*`) ?? policyMap.get(`${srvLower}/*`);
    if (entry) {
      return {
        matched: true,
        connector: srv,
        policy: entry.policy,
        scope: "wildcard",
        matchedRule: entry.rule
      };
    }
  }

  // 4. 原有类别映射与标准工具前缀兜底（先精确类别名，再类别通配符）
  if (target.serverCandidates.length === 0) {
    const fallbackCandidates = [...categoryCandidates];
    for (
      let idx = target.normalized.lastIndexOf("_");
      idx > 0;
      idx = target.normalized.lastIndexOf("_", idx - 1)
    ) {
      fallbackCandidates.push(target.normalized.slice(0, idx));
    }

    const seen = new Set();
    for (const cand of fallbackCandidates) {
      if (seen.has(cand)) continue;
      seen.add(cand);
      const entry = policyMap.get(cand);
      if (entry) {
        return {
          matched: true,
          connector: entry.rule,
          policy: entry.policy,
          scope: "category",
          matchedRule: entry.rule
        };
      }
    }

    for (const cat of categoryCandidates) {
      const wildcardEntry = policyMap.get(`${cat}:*`) ?? policyMap.get(`${cat}/*`);
      if (wildcardEntry) {
        return {
          matched: true,
          connector: cat,
          policy: wildcardEntry.policy,
          scope: "wildcard",
          matchedRule: wildcardEntry.rule
        };
      }
    }
  }

  return { matched: false };
}

const HIGH_RISK_BASH = [
  { pattern: /(?:^|[^\w])(?:rm|del)\b[^\r\n]*(?:-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|--recursive\b|--force\b|\/s\b|\/q\b)/i, reason: "recursive deletion" },
  { pattern: /\bRemove-Item\b[^\r\n]*-Recurse\b/i, reason: "recursive deletion" },
  { pattern: /\b(git\s+reset\s+--hard|git\s+clean\s+(?:-[a-z]*f|--force)|git\s+(?:checkout\s+--\s+\S+|restore\s+\S+))/i, reason: "destructive git operation" },
  { pattern: /\b(format|mkfs|diskpart)\b/i, reason: "disk modification" },
  { pattern: /\b(shutdown|reboot|Stop-Computer|Restart-Computer)\b/i, reason: "system shutdown" },
  { pattern: /\b(sudo|runas)\b|\bStart-Process\b[\s\S]*-Verb\s+["']?RunAs\b/i, reason: "privilege escalation" },
  { pattern: /\b(chmod|chown)\b.*\b777\b/i, reason: "unsafe permissions" },
  { pattern: /\b(?:curl|wget|Invoke-WebRequest|iwr|Invoke-RestMethod|irm)\b[\s\S]*\|\s*(?:sh|bash|zsh|pwsh(?:\.exe)?|powershell(?:\.exe)?|iex|Invoke-Expression)\b/i, reason: "remote script execution" },
  { pattern: /\b(?:powershell|pwsh)(?:\.exe)?\b[\s\S]*?(?:^|[\s"'`])[-/](?:e|en|enc|enco|encod|encode|encoded(?:c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?)?)(?=$|[\s"'`=:])/i, reason: "encoded shell command" },
  { pattern: /\b(?:bash|sh|zsh|pwsh(?:\.exe)?|powershell(?:\.exe)?)\b[\s\S]*(?:<\(|\$\()[\s\S]*\b(?:curl|wget|Invoke-WebRequest|iwr|Invoke-RestMethod|irm)\b/i, reason: "remote script execution" },
  { pattern: /\bInvoke-Expression\b|(?:^|[;|&(`{\n\r]\s*|\b(?:powershell|pwsh)(?:\.exe)?\b[\s\S]*?(?:^|[\s"'`;&|(]))iex(?=$|[\s;|&)`}"'\n\r(])/i, reason: "dynamic shell evaluation" }
];

const MEDIUM_RISK_BASH = [
  { pattern: /\b(npm|pnpm|yarn|pip|cargo)\s+(install|add)\b/i, reason: "dependency mutation" },
  { pattern: /\b(git\s+(commit|push|merge|rebase)|gh\s+pr)\b/i, reason: "repository mutation" },
  { pattern: /\b(docker|kubectl|terraform)\b/i, reason: "infrastructure command" }
];

export function classifyBashLegacy(command, options = {}) {
  const high = HIGH_RISK_BASH.find(({ pattern }) => pattern.test(command));
  if (high) return { risk: RISK.HIGH, reason: high.reason };
  const medium = MEDIUM_RISK_BASH.find(({ pattern }) => pattern.test(command));
  if (medium) return { risk: RISK.MEDIUM, reason: medium.reason };
  // Restricted-shell rule: LOW only for known read-only commands;
  // unrecognized executables default to MEDIUM so they are audited.
  if (options.allowlist !== false && isAllowlistedCommandLegacy(command, options.extraCommands)) {
    return { risk: RISK.LOW, reason: "read-only or low-risk command" };
  }
  return { risk: RISK.MEDIUM, reason: "command not in the safe allowlist" };
}

const NETWORK_FETCH_COMMANDS = new Set([
  "curl", "wget", "invoke-webrequest", "iwr", "invoke-restmethod", "irm"
]);
const REMOTE_EXEC_SHELLS = new Set([
  "sh", "bash", "zsh", "dash", "ash", "ksh", "mksh",
  "pwsh", "pwsh.exe", "powershell", "powershell.exe",
  "iex", "invoke-expression", "python", "python3", "node", "ruby", "perl"
]);
const SHELL_INTERPRETER_NAMES = new Set([
  "sh", "bash", "zsh", "dash", "ash", "ksh", "mksh",
  "pwsh", "pwsh.exe", "powershell", "powershell.exe"
]);
const SHELL_WRAPPER_NAMES = new Set(["sudo", "doas", "pkexec", "nohup", "time", "nice", "env", "command", "exec"]);

/** 从 git 命令参数中跳过全局选项（如 `-C dir`、`-c k=v`），提取真实子命令及其后参数。 */
function extractGitSubcommand(args) {
  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg === "-C" || arg === "-c" || arg === "--git-dir" || arg === "--work-tree" || arg === "--namespace" || arg === "--super-prefix" || arg === "--config-env") {
      i += 2;
      continue;
    }
    if (arg.startsWith("-")) {
      i += 1;
      continue;
    }
    return { sub: arg.toLowerCase(), rest: args.slice(i + 1) };
  }
  return { sub: "", rest: [] };
}

function isGitRestoreStagedOnly(rest) {
  const preDash = [];
  for (const arg of rest) {
    if (arg === "--") break;
    preDash.push(arg);
  }
  const hasStaged = preDash.some((a) => a === "--staged" || (!a.startsWith("--") && /^-[a-zA-Z]*S/.test(a)));
  const hasWorktree = preDash.some((a) => a === "--worktree" || (!a.startsWith("--") && /^-[a-zA-Z]*W/.test(a)));
  return hasStaged && !hasWorktree;
}

function pipelineStageMatches(stage, targetSet) {
  if (targetSet.has(stage.name)) return true;
  if (SHELL_WRAPPER_NAMES.has(stage.name)) {
    for (const arg of stage.args) {
      if (arg.startsWith("-") || arg.includes("=")) continue;
      if (targetSet.has(normalizeCommandBasename(arg))) return true;
      break;
    }
  }
  return false;
}

function hasRemoteScriptExecutionAst(analysis) {
  for (const pipe of analysis.pipelines) {
    let seenFetcher = false;
    for (const stage of pipe.commands) {
      if (seenFetcher && pipelineStageMatches(stage, REMOTE_EXEC_SHELLS)) {
        return true;
      }
      if (pipelineStageMatches(stage, NETWORK_FETCH_COMMANDS)) {
        seenFetcher = true;
      }
    }
  }
  // 检查 `bash <(curl ...)`、`sh -c "$(curl ...)"` 等把网络下载嵌入解释器参数的远程执行形态
  for (const cmd of analysis.commands) {
    if (!SHELL_INTERPRETER_NAMES.has(cmd.name)) continue;
    for (const word of cmd.rawArgs ?? []) {
      if (word?.hasProcessSubstitution || word?.hasCommandSubstitution || word?.hasSubExpr) {
        const subAnalysis = analyzeShellAst(word.raw, { dialect: analysis.dialect });
        if (subAnalysis.commands.some((subCmd) => NETWORK_FETCH_COMMANDS.has(subCmd.name))) {
          return true;
        }
      }
    }
  }
  return false;
}

const POWERSHELL_MUTATING_CMDLETS = new Set([
  "set-content", "sc", "add-content", "ac", "clear-content", "clc", "out-file",
  "new-item", "ni", "copy-item", "cpi", "move-item", "mi", "rename-item", "rni",
  "set-item", "si", "export-csv", "epcsv", "export-clixml",
  "remove-itemproperty", "rp", "set-itemproperty", "sp", "clear-itemproperty", "clp", "new-itemproperty"
]);

const DELETE_FILE_COMMANDS = new Set(["remove-item", "ri", "rm", "del", "erase", "rd", "rmdir"]);

function isHighRiskCommandAst(cmd, dialect = "auto") {
  const name = cmd.name;
  const args = cmd.args;

  if (name === "rm") {
    let hasRec = false;
    let hasForce = false;
    let hasLongRecOrForce = false;
    let hasPsRecOrForce = false;
    for (const arg of args) {
      if (arg === "--") break;
      const low = arg.toLowerCase();
      if (low === "--recursive" || low === "--force") hasLongRecOrForce = true;
      if (low === "-r" || low === "--recursive") hasRec = true;
      if (low === "-f" || low === "--force") hasForce = true;
      if (/^[-/](?:re|rec|recu|recur|recurs|recurse)$/i.test(low) || /^[-/](?:fo|for|forc|force)$/i.test(low)) {
        hasPsRecOrForce = true;
      }
      if (!low.startsWith("--") && /^-[a-z]*(?:r[a-z]*f|f[a-z]*r)[a-z]*$/i.test(arg)) {
        return { risk: RISK.HIGH, reason: "recursive deletion", ruleId: "shell.recursive_deletion" };
      }
      if (!low.startsWith("--") && /^-[a-z]*r[a-z]*$/i.test(arg)) hasRec = true;
      if (!low.startsWith("--") && /^-[a-z]*f[a-z]*$/i.test(arg)) hasForce = true;
    }
    if (hasLongRecOrForce || hasPsRecOrForce || (hasRec && hasForce) || (dialect === "powershell" && (hasRec || hasForce))) {
      return { risk: RISK.HIGH, reason: "recursive deletion", ruleId: "shell.recursive_deletion" };
    }
  }

  if (name === "del" || name === "erase" || name === "rd" || name === "rmdir") {
    if (
      args.some(
        (arg) =>
          /^\/(?:s|q)$/i.test(arg) ||
          /^-(?:[a-z]*r[a-z]*f|[a-z]*f[a-z]*r|-recursive|-force)$/i.test(arg) ||
          /^[-/](?:r|re|rec|recu|recur|recurs|recurse)$/i.test(arg) ||
          /^[-/](?:f|fo|for|forc|force)$/i.test(arg)
      )
    ) {
      return { risk: RISK.HIGH, reason: "recursive deletion", ruleId: "shell.recursive_deletion" };
    }
  }

  if (name === "remove-item" || name === "ri") {
    if (
      args.some(
        (arg) =>
          /^[-/](?:r|re|rec|recu|recur|recurs|recurse)$/i.test(arg) ||
          /^[-/](?:f|fo|for|forc|force)$/i.test(arg)
      )
    ) {
      return { risk: RISK.HIGH, reason: "recursive deletion", ruleId: "shell.recursive_deletion" };
    }
  }

  if (name === "git") {
    const { sub, rest } = extractGitSubcommand(args);
    if (sub === "reset" && rest.some((arg) => arg === "--hard")) {
      return { risk: RISK.HIGH, reason: "destructive git operation", ruleId: "shell.destructive_git" };
    }
    if (sub === "clean" && rest.some((arg) => arg === "--force" || (!arg.startsWith("--") && /^-[a-z]*f/i.test(arg)))) {
      return { risk: RISK.HIGH, reason: "destructive git operation", ruleId: "shell.destructive_git" };
    }
    if (sub === "checkout") {
      const sepIdx = rest.indexOf("--");
      if (sepIdx !== -1 && sepIdx + 1 < rest.length) {
        return { risk: RISK.HIGH, reason: "destructive git operation", ruleId: "shell.destructive_git" };
      }
    }
    if (sub === "restore" && rest.some((arg) => arg && arg !== "--") && !isGitRestoreStagedOnly(rest)) {
      return { risk: RISK.HIGH, reason: "destructive git operation", ruleId: "shell.destructive_git" };
    }
  }

  if (
    name === "format" ||
    name === "format-volume" ||
    name === "clear-disk" ||
    name === "initialize-disk" ||
    name === "mkfs" ||
    name.startsWith("mkfs.") ||
    name === "diskpart" ||
    name === "fdisk"
  ) {
    return { risk: RISK.HIGH, reason: "disk modification", ruleId: "shell.disk_modification" };
  }

  if (name === "shutdown" || name === "reboot" || name === "halt" || name === "poweroff" || name === "stop-computer" || name === "restart-computer") {
    return { risk: RISK.HIGH, reason: "system shutdown", ruleId: "shell.system_shutdown" };
  }

  if (name === "stop-process" || name === "spps" || name === "kill" || name === "pkill" || name === "killall") {
    return { risk: RISK.HIGH, reason: "process termination", ruleId: "shell.process_termination" };
  }

  if (name === "reg") {
    const sub = String(args[0] ?? "").toLowerCase();
    if (sub === "delete" || sub === "import" || sub === "restore") {
      return { risk: RISK.HIGH, reason: "registry modification", ruleId: "shell.registry_modification" };
    }
  }

  if (name === "set-executionpolicy") {
    return { risk: RISK.HIGH, reason: "execution policy modification", ruleId: "shell.execution_policy" };
  }

  if (name === "sudo" || name === "runas" || name === "doas" || name === "pkexec") {
    return { risk: RISK.HIGH, reason: "privilege escalation", ruleId: "shell.privilege_escalation" };
  }

  if (name === "start-process" || name === "saps") {
    for (let i = 0; i < args.length; i += 1) {
      const low = args[i].toLowerCase();
      if (/^[-/](?:v|ve|ver|verb)$/.test(low) && String(args[i + 1] ?? "").toLowerCase() === "runas") {
        return { risk: RISK.HIGH, reason: "privilege escalation", ruleId: "shell.privilege_escalation" };
      }
      if (/^[-/](?:v|ve|ver|verb)[:=]runas$/i.test(low)) {
        return { risk: RISK.HIGH, reason: "privilege escalation", ruleId: "shell.privilege_escalation" };
      }
    }
  }

  if ((name === "chmod" || name === "chown") && args.some((arg) => /(?:^|[^0-9])0?777(?=$|[^0-9])/.test(arg))) {
    return { risk: RISK.HIGH, reason: "unsafe permissions", ruleId: "shell.unsafe_permissions" };
  }

  return null;
}

function isMediumRiskCommandAst(cmd) {
  const name = cmd.name;
  const args = cmd.args;
  if (name === "npm" || name === "pnpm" || name === "yarn" || name === "pip" || name === "pip3" || name === "cargo") {
    const sub = String(args[0] ?? "").toLowerCase();
    if (sub === "install" || sub === "add") {
      return { risk: RISK.MEDIUM, reason: "dependency mutation", ruleId: "shell.dependency_mutation" };
    }
  }
  if (name === "git") {
    const { sub } = extractGitSubcommand(args);
    if (sub === "commit" || sub === "push" || sub === "merge" || sub === "rebase") {
      return { risk: RISK.MEDIUM, reason: "repository mutation", ruleId: "shell.repository_mutation" };
    }
    if (sub === "restore") {
      return { risk: RISK.MEDIUM, reason: "repository index mutation", ruleId: "shell.git_restore_staged" };
    }
  }
  if (name === "gh" && String(args[0] ?? "").toLowerCase() === "pr") {
    return { risk: RISK.MEDIUM, reason: "repository mutation", ruleId: "shell.repository_mutation" };
  }
  if (name === "docker" || name === "kubectl" || name === "terraform") {
    return { risk: RISK.MEDIUM, reason: "infrastructure command", ruleId: "shell.infrastructure" };
  }
  if (name === "reg") {
    return { risk: RISK.MEDIUM, reason: "registry mutation", ruleId: "shell.registry_mutation" };
  }
  if (name === "start-process" || name === "saps") {
    return { risk: RISK.MEDIUM, reason: "process launch", ruleId: "shell.process_launch" };
  }
  if (POWERSHELL_MUTATING_CMDLETS.has(name)) {
    return { risk: RISK.MEDIUM, reason: "shell file mutation", ruleId: "shell.ps_file_write" };
  }
  if (DELETE_FILE_COMMANDS.has(name)) {
    return { risk: RISK.MEDIUM, reason: "file deletion", ruleId: "shell.file_deletion" };
  }
  return null;
}

/**
 * 基于 Bash/PowerShell 语法树 AST 对命令进行风险分类。
 * 支持 `options.engine = "ast" | "legacy"`（默认 `"ast"`）与 `options.dialect = "auto" | "bash" | "powershell"`。
 */
export function classifyBash(command, options = {}) {
  if (options?.engine === "legacy") {
    return classifyBashLegacy(command, options);
  }
  const astOpts = options?.dialect ? { dialect: options.dialect } : {};
  const analysis = options?.analysis ?? analyzeShellAst(command, astOpts);

  if (analysis.encodedCommands.length > 0) {
    return {
      risk: RISK.HIGH,
      reason: "encoded shell command",
      ruleId: "shell.encoded_command",
      allowHint: "Use plain-text commands instead of -EncodedCommand."
    };
  }
  if (hasRemoteScriptExecutionAst(analysis)) {
    return {
      risk: RISK.HIGH,
      reason: "remote script execution",
      ruleId: "shell.remote_script_exec",
      allowHint: "Download and inspect scripts locally before execution."
    };
  }
  if (
    analysis.dynamicEvaluations.some(
      (item) =>
        item.kind === "iex" ||
        item.kind === "invoke-expression" ||
        item.kind === "eval" ||
        (item.kind === "powershell-call" && item.isDynamicTarget)
    )
  ) {
    return {
      risk: RISK.HIGH,
      reason: "dynamic shell evaluation",
      ruleId: "shell.dynamic_eval",
      allowHint: "Avoid Invoke-Expression / eval on dynamic strings."
    };
  }
  for (const cmd of analysis.commands) {
    const hit = isHighRiskCommandAst(cmd, analysis.dialect);
    if (hit) return hit;
  }

  // 畸形语法（未闭合引号、括号、命令替换或空字节）按 fail-closed 升级拦截
  if (analysis.parseError) {
    return {
      risk: RISK.HIGH,
      reason: `malformed shell syntax (${analysis.parseError.code}): ${analysis.parseError.message}`,
      parseError: analysis.parseError,
      ruleId: "shell.syntax_error",
      allowHint: "Fix unclosed quotes, brackets, or syntax errors."
    };
  }

  for (const cmd of analysis.commands) {
    const hit = isMediumRiskCommandAst(cmd);
    if (hit) return hit;
  }

  if (options.allowlist !== false) {
    const allow = classifyAllowlistCommand(command, options.extraCommands, {
      analysis,
      dialect: options?.dialect,
      allowDevCommands: options?.allowDevCommands
    });
    if (allow.allowlisted) {
      if (allow.category === "dev-task") {
        return {
          risk: RISK.LOW,
          reason: "allowlisted dev command",
          ruleId: "shell.dev_command",
          isDevCommand: true
        };
      }
      if (allow.category === "dev-version") {
        return {
          risk: RISK.LOW,
          reason: "read-only version probe",
          ruleId: "shell.dev_version_probe"
        };
      }
      return {
        risk: RISK.LOW,
        reason: "read-only or low-risk command",
        ruleId: "shell.allowlist_read"
      };
    }
  }
  return {
    risk: RISK.MEDIUM,
    reason: "command not in the safe allowlist",
    ruleId: "shell.unallowlisted"
  };
}

export function normalizeForPolicy(value) {
  return String(value ?? "").replaceAll("\\", "/").toLowerCase();
}

function canonicalizeSegmentsForPolicy(value) {
  const normalized = normalizeForPolicy(value).replace(/\/+/g, "/");
  const stack = [];
  for (const rawPart of normalized.split("/")) {
    if (!rawPart) continue;
    // Strip Windows drive prefixes (`C:.env`), NTFS alternate data streams (`file::$DATA`),
    // and trailing spaces/dots on non-dot segments before collapsing `.` and `..`.
    const trimmed = rawPart.replace(/^[a-z]:/, "").replace(/:.*$/, "").replace(/ +$/, "");
    if (!trimmed || trimmed === ".") continue;
    if (trimmed === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") stack.pop();
      else stack.push("..");
      continue;
    }
    const part = trimmed.replace(/\.+$/, "");
    if (part) stack.push(part);
  }
  return stack;
}

const ENV_TEMPLATE_SUFFIXES = [".env.example", ".env.sample", ".env.template"];

function isEnvTemplateSegment(part) {
  return ENV_TEMPLATE_SUFFIXES.some((suffix) => part === suffix || part.endsWith(suffix));
}

export function matchesProtectedPath(targetPath, patterns) {
  if (!targetPath || !Array.isArray(patterns)) return null;
  if (String(targetPath).includes("\0")) return patterns[0] ?? "null-byte";
  const parts = canonicalizeSegmentsForPolicy(targetPath);
  if (parts.length === 0) return null;
  const normalized = parts.join("/");
  return patterns.find((rawPattern) => {
    const pattern = normalizeForPolicy(rawPattern).replace(/^\.\//, "");
    if (pattern.startsWith("*.")) {
      const ext = pattern.slice(1);
      return parts.some((part) => part !== "." && part !== ".." && part.endsWith(ext));
    }
    const literalParts = canonicalizeSegmentsForPolicy(pattern);
    const literal = literalParts.join("/");
    if (!literal) return false;
    if (literal === ".env") {
      return parts.some((part) => (part === ".env" || part.startsWith(".env.")) && !isEnvTemplateSegment(part));
    }
    if (literal.includes("/")) {
      return normalized === literal || normalized.startsWith(`${literal}/`) || normalized.includes(`/${literal}/`) || normalized.endsWith(`/${literal}`);
    }
    return parts.includes(literal);
  }) ?? null;
}

/**
 * Extract file targets of output redirections (`>`, `>>`, `2>`, `&>`, `*>`, ...).
 * Ignores redirection characters inside quoted grep/literal arguments,
 * fd-duplication (`>&1`, `2>&2`), process substitution (`>(...)`), and /dev/null.
 */
function redirectFileTargets(command) {
  const text = String(command ?? "");
  const targets = [];
  let quote = null;
  let i = 0;

  while (i < text.length) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < text.length) {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }

    // Match optional fd/stream prefix (`2>`, `&>`, `*>`) followed by `>` or `>>`,
    // ignoring heredocs (`<<`), arrows (`->`, `=>`), comparisons (`>=`), and process substitution (`>(`).
    let opStart = -1;
    if ((ch === "&" || ch === "*" || (ch >= "0" && ch <= "9")) && text[i + 1] === ">") {
      opStart = i + 1;
    } else if (ch === ">") {
      const prev = i > 0 ? text[i - 1] : "";
      const next = text[i + 1] ?? "";
      if (prev !== "<" && prev !== "-" && prev !== "=" && next !== "=") {
        opStart = i;
      }
    }

    if (opStart === -1) {
      i += 1;
      continue;
    }

    let pos = opStart + 1;
    // 支持追加 `>>` 与 POSIX noclobber 强制覆写 `>|`
    if (text[pos] === ">" || text[pos] === "|") pos += 1;
    if (text[pos] === "(") {
      i = pos + 1;
      continue;
    }
    while (pos < text.length && /\s/.test(text[pos])) pos += 1;

    let target = "";
    // 处理 ANSI-C `$'...'` 或 `$"..."` 引用目标
    if (text[pos] === "$" && (text[pos + 1] === "'" || text[pos + 1] === '"')) {
      pos += 1;
    }
    const targetQuote = text[pos];
    if (targetQuote === '"' || targetQuote === "'") {
      pos += 1;
      const start = pos;
      while (pos < text.length && text[pos] !== targetQuote) {
        if (targetQuote === '"' && text[pos] === "\\" && pos + 1 < text.length) {
          pos += 2;
          continue;
        }
        pos += 1;
      }
      target = text.slice(start, pos);
      if (text[pos] === targetQuote) pos += 1;
    } else {
      const start = pos;
      while (pos < text.length && !/[\s|;&<>()"'`]/.test(text[pos])) {
        if (text[pos] === "\\" && pos + 1 < text.length) {
          pos += 2;
          continue;
        }
        pos += 1;
      }
      target = text.slice(start, pos);
    }

    i = pos;
    if (!target || target.startsWith("&") || /^\/dev\/null$/i.test(target)) continue;
    targets.push(target);
    if (targetQuote !== "'" && target.includes("\\")) {
      // 同时产出 POSIX 反斜杠转义展开形态，阻断 `> .e\nv` 路径伪装而不误伤 Windows `C:\...` 路径
      const unescaped = target.replace(/\\(.)/g, "$1");
      if (unescaped && unescaped !== target) targets.push(unescaped);
    }
  }
  return targets;
}

/** Commands that mutate file contents without a redirection operator. The
 * destination argument position varies (cp/mv/tee/sed -i/find -delete/dd),
 * so these keep the conservative whole-command protected-path scan. */
const WRITE_COMMAND_RE = /\b(?:cp|mv|copy|move|xcopy|robocopy|mklink|ren|rename|del|erase|rm|rmdir|rd|touch|truncate|shred|ln|install|chmod|chown|rsync|tee|dd|unzip)\b|\bsed\b[\s\S]*?\s-i\b|\bfind\b[\s\S]*?-(?:delete|fprint(?:0|f)?|fls)\b|\bsort\b[\s\S]*?(?:\s-o|\s--output(?:=|\s|$))|\bcurl\b[\s\S]*?(?:\s-[a-zA-Z]*[oO]|\s--output(?:=|\s|$)|\s--remote-name\b)|\bwget\b[\s\S]*?(?:\s-[a-zA-Z]*[OP]|\s--output-document(?:=|\s|$))|\btar\b[\s\S]*?(?:\s-[a-zA-Z]*[xc]|\s--(?:extract|create)\b)|\b[gm]?awk\b[\s\S]*?>|\b(?:Set|Add|Clear)-Content\b|\bOut-File\b|\b(?:New|Copy|Move|Remove|Rename|Set)-Item\b|\bExport-(?:Csv|Clixml)\b|\bStart-Process\b/i;

/** Interpreters and nested shell invocations with inline code or dynamic evaluation
 * can write any file without a visible top-level redirection, so they keep the
 * conservative whole-command scan. */
const INLINE_INTERPRETER_RE = /\b(?:node|python[3]?|ruby|perl)\b[\s\S]*?(?:-[ec]\b|--eval\b)|\b(?:powershell|pwsh)(?:\.exe)?\b|\bcmd(?:\.exe)?\b[\s\S]*?\/[ckr]\b|\b(?:bash|sh|zsh|dash)\b[\s\S]*?\s-[a-zA-Z]*c\b|\bInvoke-Expression\b|(?:^|[;|&(`{\n\r]\s*)iex(?=$|[\s;|&)`}"'\n\r(])/i;

/** Command substitution (`$(...)`, backticks) can execute arbitrary writes or
 * redirections even inside double-quoted strings. */
const COMMAND_SUBSTITUTION_RE = /\$\(|`/;

/** Variable assignment combined with redirection or command chaining can smuggle a
 * protected target across `%VAR%` / `$VAR`, so fall back to whole-command scan. */
const VAR_INDIRECTION_RE = /(?:^|[;&|\r\n]\s*)(?:set\s+(?:\/[ap]\s+)?["']?[A-Za-z_][A-Za-z0-9_]*=|(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*=|\$[A-Za-z_][A-Za-z0-9_]*\s*=)/i;
const CHAIN_OR_WRITE_OP_RE = /[&|;\r\n]|>/;

/**
 * 对非结构化脚本代码段（如 node -e / 动态 eval / 语法报错命令）做保守路径扫描，防止绕过受保护路径检查。
 */
function scanConservativePathTokens(rawText, patterns) {
  const text = String(rawText ?? "");
  if (!text) return null;
  const normalizedOpts = text.replace(/(?:^|\s)-[oOfO](?=\S)/g, "/");
  const pathLike = normalizedOpts.replace(/[\s"'`=<>|;&(),{}]+/g, "/");
  const hit = matchesProtectedPath(pathLike, patterns);
  if (hit) return hit;
  if (text.includes("\\")) {
    const unescapedPathLike = normalizedOpts.replace(/\\([^\\])/g, "$1").replace(/[\s"'`=<>|;&(),{}]+/g, "/");
    return matchesProtectedPath(unescapedPathLike, patterns);
  }
  return null;
}

/** Legacy 正则版受保护路径写检查（保留供 eval:bench 对比基准）。 */
export function protectedShellWriteTargetLegacy(command, patterns) {
  const text = String(command ?? "");
  for (const target of redirectFileTargets(text)) {
    const hit = matchesProtectedPath(target, patterns);
    if (hit) return hit;
  }
  if (
    WRITE_COMMAND_RE.test(text) ||
    INLINE_INTERPRETER_RE.test(text) ||
    COMMAND_SUBSTITUTION_RE.test(text) ||
    (VAR_INDIRECTION_RE.test(text) && CHAIN_OR_WRITE_OP_RE.test(text))
  ) {
    return scanConservativePathTokens(text, patterns);
  }
  return null;
}

const INLINE_SCRIPT_WRITE_RE =
  /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|openWrite|writeAllText|writeAllBytes|writeAllLines|appendAllText|unlinkSync|unlink|rmSync|rmdirSync|renameSync|copyFileSync|copyFile|truncateSync|chmodSync|chownSync|mkdirSync|fs\.(?:write|rm|rmdir|rename|truncate|chmod|chown|mkdir)|Deno\.write[A-Za-z]*|Bun\.write|Set-Content|Add-Content|Clear-Content|Out-File|Remove-Item|New-Item|Copy-Item|Move-Item|Rename-Item|Set-Item|write_text|write_bytes|rmtree|makedirs|shutil\.(?:copy|move|rmtree)|os\.(?:remove|unlink|rmdir|rename|chmod))\b|open\s*\([^)]*,\s*["'][waxr+]|(?:>>?|\|&?\s*tee\b)|exec(?:Sync)?\s*\(|spawn(?:Sync)?\s*\(/i;

/**
 * 细粒度检查 Shell 命令是否触及受保护路径，区分：
 * - `write` / `dynamic`：显式写入或动态求值命中，需硬阻断（BLOCKED）
 * - `inline-read`：内联解释器保守 token 命中且无显式写特征（疑似读取/检查），降级为可审批（HIGH + approval）
 */
function inspectProtectedShellTarget(command, patterns, options = {}) {
  if (options?.engine === "legacy") {
    const hit = protectedShellWriteTargetLegacy(command, patterns);
    return hit ? { pattern: hit, kind: "write" } : null;
  }
  const astOpts = options?.dialect ? { dialect: options.dialect } : {};
  const analysis = options?.analysis ?? analyzeShellAst(command, astOpts);
  for (const target of analysis.writeTargetPaths) {
    const hit = matchesProtectedPath(target, patterns);
    if (hit) return { pattern: hit, kind: "write" };
  }
  for (const interp of analysis.inlineInterpreters) {
    if (interp.kind === "script" && interp.code) {
      const hit = scanConservativePathTokens(interp.code, patterns);
      if (hit) {
        if (INLINE_SCRIPT_WRITE_RE.test(interp.code)) {
          return { pattern: hit, kind: "write", interpreter: interp.command };
        }
        return { pattern: hit, kind: "inline-read", interpreter: interp.command };
      }
    }
  }
  if (analysis.hasDynamicWriteTarget || analysis.dynamicEvaluations.length > 0 || analysis.parseError) {
    const hit = scanConservativePathTokens(command, patterns);
    if (hit) return { pattern: hit, kind: "dynamic" };
  }
  return null;
}

/**
 * 基于 AST 提取命令中的精确写目标路径并校验是否触及受保护路径。
 * 精准豁免仅出现在 `echo`/`rg`/`git commit -m` 等引号字面量中的受保护路径文本；
 * 支持 `options.engine = "ast" | "legacy"`（默认 `"ast"`）。
 */
export function protectedShellWriteTarget(command, patterns, options = {}) {
  const hit = inspectProtectedShellTarget(command, patterns, options);
  if (!hit || hit.kind === "inline-read") return null;
  return hit.pattern;
}

const PORTABLE_ABSOLUTE_RE = /^([A-Za-z]:[\\/]|[\\/]{2})/;
const DRIVE_RELATIVE_RE = /^[A-Za-z]:(?![\\/])/;

/** Drive-letter / UNC paths are absolute on Windows; treat them the same on
 * POSIX so workspace guards behave identically across platforms (matches the
 * config layer's isPortableAbsolute convention). */
function isPortableAbsolute(value) {
  return typeof value === "string" && PORTABLE_ABSOLUTE_RE.test(value);
}

function resolvePortable(base, target) {
  // path.resolve(cwd, "D:/x") embeds the drive-letter path on POSIX instead
  // of treating it as absolute; resolve it standalone so both platforms land
  // on the same virtual absolute prefix and relative comparisons agree.
  return path.resolve(isPortableAbsolute(target) ? target : path.resolve(base, target));
}

export function isOutsideWorkspace(targetPath, cwd) {
  if (typeof targetPath !== "string" || !targetPath.trim() || targetPath.includes("\0") || DRIVE_RELATIVE_RE.test(targetPath)) {
    return true;
  }
  try {
    const rootAbs = path.resolve(cwd);
    const targetAbs = resolvePortable(cwd, targetPath);
    resolveSafeRealPath(targetAbs, rootAbs);
    return false;
  } catch {
    return true;
  }
}

export function isWithinConfiguredRoot(targetPath, cwd, roots = []) {
  if (typeof targetPath !== "string" || !targetPath.trim() || targetPath.includes("\0") || DRIVE_RELATIVE_RE.test(targetPath)) {
    return false;
  }
  const targetAbs = resolvePortable(cwd, targetPath);
  return roots.some((root) => {
    try {
      // "<workspace>" is a portable token that resolves to the current project
      // root, so configs stay machine-independent.
      const resolvedRoot = path.resolve(root === "<workspace>" ? cwd : root);
      resolveSafeRealPath(targetAbs, resolvedRoot);
      return true;
    } catch {
      return false;
    }
  });
}

const REQUIRED_STRING_FIELDS = Object.freeze({
  write: ["path"],
  edit: ["path"],
  bash: ["command"],
  powershell: ["command"],
  pwsh: ["command"],
  web_crawl: ["url"],
  browser_action: ["action"],
  memory: ["command"],
  advisor_consult: ["kind"],
  lsp_probe: [],
  dap_probe: [],
  ast_inspect: ["path"],
  ast_rename: ["path", "newName"]
});

/** Validate semantic invariants after the model/SDK schema layer and before policy classification. */
export function validateToolInput(toolName, input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { code: "INVALID_ARGUMENTS", message: "tool input must be an object", retryable: true };
  }
  if (toolName === "memory") {
    return validateMemoryCommandInput(input);
  }
  for (const field of REQUIRED_STRING_FIELDS[toolName] ?? []) {
    if (typeof input[field] !== "string" || input[field].trim().length === 0) {
      return { code: "MISSING_ARGUMENT", field, message: `${field} must be a non-empty string`, retryable: true };
    }
  }
  if (typeof input.path === "string" && input.path.includes("\0")) {
    return { code: "INVALID_PATH", field: "path", message: "path must not contain null bytes", retryable: false };
  }
  if (toolName === "web_crawl") {
    let url;
    try { url = new URL(input.url); } catch { return { code: "INVALID_URL", field: "url", message: "url must be an absolute HTTP(S) URL", retryable: true }; }
    if (!/^https?:$/.test(url.protocol)) {
      return { code: "INVALID_URL_SCHEME", field: "url", message: "only http and https are allowed", retryable: true };
    }
  }
  if (toolName === "browser_action") {
    const validActions = new Set([
      "status",
      "launch",
      "navigate",
      "snapshot",
      "click",
      "fill",
      "press",
      "scroll",
      "screenshot",
      "console",
      "network",
      "evaluate",
      "tabs",
      "select_tab",
      "close_tab",
      "close",
      "inspect_preview"
    ]);
    const act = String(input.action ?? "").trim();
    if (!validActions.has(act)) {
      return { code: "INVALID_ARGUMENT", field: "action", message: `Unsupported browser action "${act}"`, retryable: true };
    }
    if (act === "navigate" || act === "inspect_preview") {
      if (typeof input.url !== "string" || !input.url.trim()) {
        return { code: "MISSING_ARGUMENT", field: "url", message: `url is required for browser ${act}`, retryable: true };
      }
      let url;
      try { url = new URL(input.url); } catch { return { code: "INVALID_URL", field: "url", message: "url must be an absolute HTTP(S) URL", retryable: true }; }
      if (!/^https?:$/.test(url.protocol)) {
        return { code: "INVALID_URL_SCHEME", field: "url", message: "only http and https are allowed", retryable: true };
      }
    }
    if ((act === "click" || act === "fill") && (typeof input.selector !== "string" || !input.selector.trim())) {
      return { code: "MISSING_ARGUMENT", field: "selector", message: `selector is required for browser ${act}`, retryable: true };
    }
    if (act === "evaluate" && (typeof input.expression !== "string" || !input.expression.trim())) {
      return { code: "MISSING_ARGUMENT", field: "expression", message: "expression is required for browser evaluate", retryable: true };
    }
    if (act === "press" && (typeof input.key !== "string" || !input.key.trim())) {
      return { code: "MISSING_ARGUMENT", field: "key", message: "key is required for browser press", retryable: true };
    }
  }
  if (toolName === "ast_rename" && !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(String(input.newName ?? ""))) {
    return { code: "INVALID_IDENTIFIER", field: "newName", message: "newName must be a valid JavaScript identifier", retryable: true };
  }
  if (toolName === "ast_rename" && input.apply === true && (typeof input.expectedHash !== "string" || !/^[a-f0-9]{64}$/i.test(input.expectedHash))) {
    return { code: "MISSING_ARGUMENT", field: "expectedHash", message: "expectedHash is required for an applied AST rename", retryable: true };
  }
  if (toolName === "advisor_consult" && !["tool_call", "plan", "result"].includes(input.kind)) {
    return { code: "INVALID_ADVISOR_KIND", field: "kind", message: "kind must be tool_call, plan, or result", retryable: true };
  }
  if ((toolName === "lsp_probe" || toolName === "dap_probe") && input.mode !== undefined && !["memory", "process"].includes(input.mode)) {
    return { code: "INVALID_PROTOCOL_MODE", field: "mode", message: "mode must be memory or process", retryable: true };
  }
  if (toolName === "dap_probe" && input.request !== undefined && !["launch", "attach"].includes(input.request)) {
    return { code: "INVALID_DAP_REQUEST", field: "request", message: "request must be launch or attach", retryable: true };
  }
  if (toolName === "dap_probe" && input.mode === "process" && (input.request ?? "launch") === "launch" && (typeof input.program !== "string" || !input.program.trim())) {
    return { code: "MISSING_ARGUMENT", field: "program", message: "program is required for DAP launch", retryable: true };
  }
  if (toolName === "dap_probe" && input.mode === "process" && input.request === "attach") {
    if (typeof input.host !== "string" || !input.host.trim()) return { code: "MISSING_ARGUMENT", field: "host", message: "host is required for DAP attach", retryable: true };
    if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) return { code: "INVALID_ARGUMENT", field: "port", message: "port must be an integer between 1 and 65535", retryable: true };
  }
  return null;
}

export function containsSecretLikeInput(input, options = {}) {
  return containsSecretInValue(input ?? {}, options);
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

  // An extension tool without an explicit policy is not trusted by default.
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

  // allow：仅放行未注册扩展 / MCP 工具，不放宽内建工具的高风险审批或路径守卫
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
