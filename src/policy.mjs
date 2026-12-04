import path from "node:path";
import { createHash } from "node:crypto";
import { validateMemoryCommandInput } from "#protocol/memory-port";
import { resolveSafeRealPath } from "#protocol/path-safety";
import { RISK } from "#protocol/permission";
import { containsSecretInValue } from "#protocol/secrets";
import { isAllowlistedCommand } from "./shell-allowlist.mjs";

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
  } else if (lowerToolName === "bash" || lowerToolName === "powershell") {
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

export function classifyBash(command, options = {}) {
  const high = HIGH_RISK_BASH.find(({ pattern }) => pattern.test(command));
  if (high) return { risk: RISK.HIGH, reason: high.reason };
  const medium = MEDIUM_RISK_BASH.find(({ pattern }) => pattern.test(command));
  if (medium) return { risk: RISK.MEDIUM, reason: medium.reason };
  // Restricted-shell rule: LOW only for known read-only commands;
  // unrecognized executables default to MEDIUM so they are audited.
  if (options.allowlist !== false && isAllowlistedCommand(command, options.extraCommands)) {
    return { risk: RISK.LOW, reason: "read-only or low-risk command" };
  }
  return { risk: RISK.MEDIUM, reason: "command not in the safe allowlist" };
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
    if (literal === ".env") return parts.some((part) => part === ".env" || part.startsWith(".env."));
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

/** Return the protected pattern a shell command would WRITE to, or null.
 * Redirection targets are checked precisely (read sources mentioning a
 * protected path no longer trigger a block); mutating commands without
 * explicit targets keep the conservative whole-command scan. */
export function protectedShellWriteTarget(command, patterns) {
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
    const normalizedOpts = text.replace(/(?:^|\s)-[oOfO](?=\S)/g, "/");
    const pathLike = normalizedOpts.replace(/[\s"'`=<>|;&(),{}]+/g, "/");
    const hit = matchesProtectedPath(pathLike, patterns);
    if (hit) return hit;
    if (text.includes("\\")) {
      const unescapedPathLike = normalizedOpts.replace(/\\([^\\])/g, "$1").replace(/[\s"'`=<>|;&(),{}]+/g, "/");
      return matchesProtectedPath(unescapedPathLike, patterns);
    }
  }
  return null;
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

function classifyBaseToolCall(toolName, input, config, cwd) {
  if (containsSecretLikeInput(input, { ignoreKeys: ["old_str", "oldText"] })) {
    return { risk: RISK.BLOCKED, reason: "possible raw secret in tool arguments", approval: false, redactInput: true };
  }

  if (toolName === "bash") {
    const command = String(input?.command ?? "");
    const protectedPattern = protectedShellWriteTarget(command, config.protectPaths);
    if (protectedPattern) {
      return { risk: RISK.BLOCKED, reason: `shell write targets protected path: ${protectedPattern}`, approval: false };
    }
    const result = classifyBash(command, {
      allowlist: config.commandAllowlist?.enabled !== false,
      extraCommands: config.commandAllowlist?.extraCommands ?? []
    });
    return { ...result, approval: result.risk === RISK.HIGH && config.approval.highRiskBash };
  }

  if (toolName === "ast_inspect") {
    return { risk: RISK.LOW, reason: "read-only AST inspection", approval: false };
  }

  if (toolName === "ast_rename" && input?.apply !== true) {
    return { risk: RISK.LOW, reason: "AST rename preview", approval: false };
  }

  if (toolName === "write" || toolName === "edit" || toolName === "ast_rename") {
    const targetPath = String(input?.path ?? "");
    const protectedPattern = matchesProtectedPath(targetPath, config.protectPaths);
    if (protectedPattern) {
      return { risk: RISK.BLOCKED, reason: `protected path matched: ${protectedPattern}`, approval: false };
    }
    if (isOutsideWorkspace(targetPath, cwd)) {
      const externalPolicy = config.approval.externalEditPolicy ?? "prompt";
      if (externalPolicy === "deny") {
        return { risk: RISK.BLOCKED, reason: "external edit denied by policy", approval: false };
      }
      if (externalPolicy === "auto" && isWithinConfiguredRoot(targetPath, cwd, config.approval.externalEditRoots ?? [])) {
        return { risk: RISK.MEDIUM, reason: "external edit root auto-approved", approval: false };
      }
      if (config.approval.writesOutsideWorkspace || externalPolicy === "prompt") {
        return { risk: RISK.HIGH, reason: "write outside workspace", approval: true };
      }
      return { risk: RISK.MEDIUM, reason: "external write requires review", approval: false };
    }
    return { risk: RISK.MEDIUM, reason: "workspace file mutation", approval: false };
  }

  if (toolName === "web_crawl") {
    return { risk: RISK.MEDIUM, reason: "external network request", approval: false };
  }

  if (toolName === "browser_action") {
    const readOnlyBrowserActions = new Set([
      "status",
      "snapshot",
      "console",
      "network",
      "tabs",
      "screenshot"
    ]);
    if (readOnlyBrowserActions.has(String(input?.action ?? ""))) {
      return { risk: RISK.LOW, reason: "read-only browser inspection", approval: false };
    }
    return { risk: RISK.MEDIUM, reason: "interactive browser control", approval: false };
  }

  if (toolName === "advisor_consult") {
    return { risk: RISK.LOW, reason: "recommendation-only advisor request", approval: false };
  }

  if (toolName === "lsp_probe" || toolName === "dap_probe") {
    if (input?.mode === "process") return { risk: RISK.HIGH, reason: "external protocol adapter process", approval: true };
    return { risk: RISK.LOW, reason: "in-memory protocol probe", approval: false };
  }

  if (toolName === "memory") {
    if (input?.command === "view") {
      return { risk: RISK.LOW, reason: "read-only memory view", approval: false };
    }
    return { risk: RISK.MEDIUM, reason: "durable file memory mutation", approval: false };
  }

  // An extension tool without an explicit policy is not trusted by default.
  return { risk: RISK.MEDIUM, reason: "unregistered tool requires explicit policy", approval: false };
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
