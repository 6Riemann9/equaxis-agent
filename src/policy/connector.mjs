/**
 * 连接器与 MCP 工具目标解析、策略规范化与 4 级优先级裁决（tool > server > wildcard > category）。
 */

const VALID_CONNECTOR_POLICIES = new Set(["allow", "ask", "block"]);

/**
 * 个人助手「读写分离」连接器安全预设（OWASP LLM01 纵深防护）：
 * - 读/检索外部邮件、日历、本地笔记与监控列表默认 `allow`（仍经由提示词注入扫描与隔离边界）；
 * - 任何外发邮件/消息、删除或修改云端数据一律 `ask` 强制确定性审批；
 * - 剪贴板/截屏等桌面感知能力默认 `ask`。
 */
export const PERSONAL_SAFE_CONNECTOR_POLICY_PRESET = Object.freeze({
  "mail:list": "allow",
  "mail:read": "allow",
  "mail:search": "allow",
  "mail:draft": "ask",
  "mail:send": "ask",
  "mail:delete": "ask",
  "notes:list": "allow",
  "notes:read": "allow",
  "notes:search": "allow",
  "notes:write": "ask",
  "calendar:list": "allow",
  "calendar:read": "allow",
  "calendar:create": "ask",
  "calendar:delete": "ask",
  "watcher:list": "allow",
  "watcher:check": "allow",
  "watcher:create": "ask",
  "im:send_external": "ask",
  "desktop-sense:clipboard_read": "ask",
  "desktop-sense:screenshot": "ask"
});

export function getConnectorPolicyPreset(name) {
  if (String(name ?? "").trim().toLowerCase() === "personal-safe") {
    return { ...PERSONAL_SAFE_CONNECTOR_POLICY_PRESET };
  }
  return null;
}

/**
 * 解析工具名称中的连接器 / MCP 目标信息。
 * 支持识别标准工具名、`mcp__<server>__<tool>`、`mcp_<server>_<tool>`、`<server>:<tool>`、`<server>/<tool>`。
 *
 * @param {string} toolName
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
 * 当非空 JSON 字符串解析失败时标记 `malformed: true`，交由调用方执行 Fail-Closed 拦截而非静默放行。
 */
function normalizeConnectorPolicies(policies) {
  /** @type {Map<string, { rule: string; policy: "allow" | "ask" | "block" }>} */
  const map = new Map();
  if (!policies) return { map, malformed: false };

  let source = policies;
  if (typeof source === "string") {
    const trimmed = source.trim();
    if (!trimmed) return { map, malformed: false };
    try {
      source = JSON.parse(trimmed);
    } catch (err) {
      console.warn(
        "[policy/connector] Invalid connectorPolicies JSON; failing closed:",
        err instanceof Error ? err.message : String(err)
      );
      return { map, malformed: true };
    }
    if (!source || typeof source !== "object") {
      return { map, malformed: true };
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
    return { map, malformed: false };
  }

  if (Array.isArray(source)) {
    for (const item of source) {
      if (item && typeof item === "object") {
        addEntry(item.id ?? item.connector, item.policy);
      }
    }
    return { map, malformed: false };
  }

  if (typeof source === "object") {
    for (const [key, val] of Object.entries(source)) {
      addEntry(key, val);
    }
  }

  return { map, malformed: false };
}

/**
 * 获取标准工具名对应的传统类别连接器候选列表。
 */
function getConnectorCategoryCandidates(lowerToolName) {
  /** @type {string[]} */
  const candidates = [];
  if (lowerToolName === "web_crawl" || lowerToolName === "web_fetch") {
    candidates.push("web-crawler", "browser", "search", "firecrawl");
  } else if (lowerToolName.startsWith("web_search")) {
    candidates.push("web-crawler", "search", "firecrawl", "browser");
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
  } else if (lowerToolName.startsWith("mail_") || lowerToolName === "mail_connector") {
    candidates.push("mail");
  } else if (lowerToolName.startsWith("notes_") || lowerToolName === "notes_vault") {
    candidates.push("notes");
  } else if (lowerToolName.startsWith("calendar_")) {
    candidates.push("calendar");
  } else if (lowerToolName.startsWith("watcher_")) {
    candidates.push("watcher");
  } else if (lowerToolName.startsWith("desktop_sense")) {
    candidates.push("desktop-sense");
  } else if (lowerToolName.startsWith("file_organizer")) {
    candidates.push("file-organizer");
  } else if (lowerToolName === "ecosystem_catalog" || lowerToolName === "app_connector" || lowerToolName === "consumer_app_handoff") {
    candidates.push("ecosystem");
  } else if (lowerToolName === "mail_accounts") {
    candidates.push("mail");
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
 */
export function resolveConnectorToolPolicy(toolName, policies) {
  const target = parseConnectorToolTarget(toolName);
  const { map: policyMap, malformed } = normalizeConnectorPolicies(policies);
  if (!target.raw) return { matched: false };
  if (malformed) {
    return {
      matched: true,
      connector: target.server ?? "connector-policy",
      policy: "block",
      scope: "malformed",
      matchedRule: "<invalid-json>"
    };
  }
  if (policyMap.size === 0) return { matched: false };

  const categoryCandidates = getConnectorCategoryCandidates(target.normalized);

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
