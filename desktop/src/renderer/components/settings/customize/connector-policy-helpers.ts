import type { ConnectorPolicyMap, PermissionMode, ToolPolicyDecision } from "@shared/protocol";
import { createTranslator, type Locale } from "../../../lib/i18n";

const POLICY_KEY_RE =
  /^[A-Za-z0-9_][A-Za-z0-9._-]*(?:[:/](?:\*|[A-Za-z0-9_][A-Za-z0-9._-]*))?$/;
export const SERVER_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

export function isSafePolicyKey(key: string): boolean {
  if (!key || key.length > 140) return false;
  if (key.includes("..") || /[\s\u0000-\u001f\u007f]/.test(key)) return false;
  return POLICY_KEY_RE.test(key);
}

export interface ParsedToolOverride {
  key: string;
  tool: string;
  separator: ":" | "/";
  decision: ToolPolicyDecision;
  isWildcard: boolean;
}

export interface ConnectorCardDescriptor {
  id: string;
  name: string;
  status: string;
  subtitle?: string;
  tools: string[];
  isMcp?: boolean;
  isCustomPolicyOnly?: boolean;
}

export type CoreConnectorStatus = "connected" | "degraded" | "offline" | "configured";

export interface CoreConnectorCatalogEntry extends ConnectorCardDescriptor {
  category: string;
  status: CoreConnectorStatus;
  detail: string;
}

export interface CoreConnectorCatalogInput {
  locale: Locale;
  bootstrap?: {
    engineHealth?: {
      ok?: boolean;
      version?: string;
      latencyMs?: number;
      error?: string;
    } | null;
  } | null;
  harnessSnapshot?: {
    doctor?: {
      checks?: Array<{ id: string; ok: boolean; detail?: string }>;
    } | null;
    runtime?: {
      activeExtensions?: number;
    } | null;
  } | null;
  memoryStats?: {
    backend?: string;
    totalMemories?: number;
  } | null;
}

/**
 * 解析 doctor 报告中 protocol-adapters 的单段状态（例如 "lsp=available; dap=skipped"），
 * 避免使用动态正则，按分号切片解析以兼顾安全与确定性。
 */
export function parseProtocolAdapterStatus(
  detail: string,
  kind: "lsp" | "dap"
): { status: CoreConnectorStatus; text: string } {
  const raw = typeof detail === "string" ? detail.trim() : "";
  if (!raw) {
    return { status: "configured", text: "configured" };
  }
  const prefix = `${kind.toLowerCase()}=`;
  let snippet = raw;
  for (const part of raw.split(";")) {
    const trimmed = part.trim();
    if (trimmed.toLowerCase().startsWith(prefix)) {
      snippet = trimmed.slice(prefix.length).trim();
      break;
    }
  }
  const lower = snippet.toLowerCase();
  if (/(?:^|[^a-z])available(?:$|[^a-z])/.test(lower) && !lower.includes("unavailable")) {
    return { status: "connected", text: snippet };
  }
  if (lower.includes("skipped") || lower.includes("unconfigured")) {
    return { status: "offline", text: snippet };
  }
  return { status: "degraded", text: snippet || "not detected" };
}

/**
 * 桌面端核心运行时连接器单一事实源（供 CustomizeView 与设置页 ConnectorsTab 共用）。
 */
export function buildCoreConnectorCatalog(
  input: CoreConnectorCatalogInput
): CoreConnectorCatalogEntry[] {
  const t = createTranslator(resolveConnectorHelperLocale(input.locale));
  const checks = input.harnessSnapshot?.doctor?.checks ?? [];
  const byId = new Map(checks.map((c) => [c.id, c]));
  const adapterCheck = byId.get("protocol-adapters");
  const adapterDetail = adapterCheck?.detail ?? "";
  const protocolToolsDetail = byId.get("protocol-tools")?.detail ?? "";
  const extDetail = byId.get("extension-contracts")?.detail ?? "";
  const memoryDetail = byId.get("memory-port")?.detail ?? "";

  const lsp = adapterDetail
    ? parseProtocolAdapterStatus(adapterDetail, "lsp")
    : {
        status: (adapterCheck?.ok === false ? "degraded" : "configured") as CoreConnectorStatus,
        text: adapterCheck?.ok === false ? "degraded" : "configured"
      };
  const dap = adapterDetail
    ? parseProtocolAdapterStatus(adapterDetail, "dap")
    : {
        status: (adapterCheck?.ok === false ? "degraded" : "configured") as CoreConnectorStatus,
        text: adapterCheck?.ok === false ? "degraded" : "configured"
      };

  const engineHealth = input.bootstrap?.engineHealth;
  const engineOk = Boolean(engineHealth?.ok);
  const engineVersion = typeof engineHealth?.version === "string" ? engineHealth.version.trim() : "";
  const engineLatency = typeof engineHealth?.latencyMs === "number" ? engineHealth.latencyMs : 0;
  const engineDetail = engineOk
    ? engineVersion
      ? `v${engineVersion} (${engineLatency}ms)`
      : `ready (${engineLatency}ms)`
    : engineHealth?.error || "equaxis-native unavailable";

  const totalMemories = input.memoryStats?.totalMemories ?? 0;
  const memoryBackend = input.memoryStats?.backend ?? "file";
  const crawlerGuardText = t("sx.customize.crawlerGuard");

  return [
    {
      id: "mcp-bridge",
      name: "MCP & Protocol Tools Bridge",
      category: "MCP / Tool Protocol",
      status: byId.get("protocol-tools")?.ok === false ? "degraded" : "connected",
      detail: protocolToolsDetail || t("sx.customize.protocolBridgeReady"),
      tools: ["advisor_consult", "lsp_probe", "dap_probe"]
    },
    {
      id: "lsp-adapter",
      name: "LSP Language Server",
      category: "Code Intelligence",
      status: lsp.status,
      detail: lsp.text,
      tools: ["lsp_probe", "diagnostics", "hover"]
    },
    {
      id: "dap-adapter",
      name: "DAP Debug Adapter",
      category: "Debugger Protocol",
      status: dap.status,
      detail: dap.text,
      tools: ["dap_probe", "breakpoints"]
    },
    {
      id: "memory-mcp",
      name: "File Memory & Wiki Store",
      category: "Long-Term Memory",
      status: byId.get("memory-port")?.ok === false ? "degraded" : "connected",
      subtitle: `${totalMemories} memories`,
      detail: memoryDetail || `${memoryBackend} · ${totalMemories} notes & wiki`,
      tools: ["memory"]
    },
    {
      id: "rust-native",
      name: "Equaxis Rust Native Engine",
      category: "FS / Git / ConPTY",
      status: engineOk ? "connected" : "offline",
      detail: engineDetail,
      tools: ["fs.tree", "fs.search", "fs.write", "git.diff", "pty.spawn"]
    },
    {
      id: "browser",
      name: "Managed / CDP Interactive Browser",
      category: "Interactive Browser",
      status: "configured",
      detail: "Managed Chromium / CDP interactive session",
      tools: ["browser_action"]
    },
    {
      id: "web-crawler",
      name: "SSRF-Guarded Web Crawler",
      category: "Network / Fetch",
      status: "configured",
      subtitle: crawlerGuardText,
      detail: crawlerGuardText,
      tools: ["web_search", "web_crawl", "web_fetch"]
    },
    {
      id: "companion",
      name: "Equaxis Companion Extensions",
      category: "Equaxis Extension Contracts",
      status: byId.get("extension-contracts")?.ok === false ? "degraded" : "connected",
      detail: extDetail || `${input.harnessSnapshot?.runtime?.activeExtensions ?? 0} active extensions`,
      tools: ["companion_submit_task", "companion_topology", "tool_search", "tool_schedule"]
    }
  ];
}

export function extractToolOverridesForServer(
  policies: ConnectorPolicyMap,
  serverId: string
): ParsedToolOverride[] {
  const out: ParsedToolOverride[] = [];
  for (const [key, decision] of Object.entries(policies)) {
    let sep: ":" | "/" | null = null;
    if (key.startsWith(`${serverId}:`)) sep = ":";
    else if (key.startsWith(`${serverId}/`)) sep = "/";
    if (!sep) continue;
    const tool = key.slice(serverId.length + 1);
    if (!tool) continue;
    out.push({
      key,
      tool,
      separator: sep,
      decision,
      isWildcard: tool === "*"
    });
  }
  return out.sort((a, b) => {
    if (a.isWildcard !== b.isWildcard) return a.isWildcard ? 1 : -1;
    return a.key.localeCompare(b.key);
  });
}

function resolveConnectorHelperLocale(localeOrIsZh: Locale | boolean): Locale {
  if (localeOrIsZh === "zh" || localeOrIsZh === true) return "zh";
  return "en";
}

export function normalizeServerToolRuleInput(
  serverId: string,
  rawInput: string,
  localeOrIsZh: Locale | boolean
): { ok: true; key: string } | { ok: false; error: string } {
  const t = createTranslator(resolveConnectorHelperLocale(localeOrIsZh));
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return {
      ok: false,
      error: t("sx.connectors.ruleInputEmpty")
    };
  }
  let candidate = trimmed;
  if (trimmed === "*") {
    candidate = `${serverId}:*`;
  } else if (trimmed.includes(":") || trimmed.includes("/")) {
    const ownsRule =
      trimmed.startsWith(`${serverId}:`) || trimmed.startsWith(`${serverId}/`);
    if (!ownsRule) {
      return {
        ok: false,
        error: t("sx.connectors.rulePrefixMismatch", { serverId })
      };
    }
  } else {
    candidate = `${serverId}:${trimmed}`;
  }

  if (!isSafePolicyKey(candidate)) {
    return {
      ok: false,
      error: t("sx.connectors.ruleKeyInvalid", { candidate })
    };
  }
  return { ok: true, key: candidate };
}

export function defaultDecisionForConnector(
  id: string,
  permissionMode: PermissionMode
): ToolPolicyDecision {
  if (permissionMode === "plan") {
    if (id === "rust-native" || id === "web-crawler" || id === "memory-mcp") return "allow";
    return "block";
  }
  if (permissionMode === "zen") {
    return "allow";
  }
  if (permissionMode === "dontAsk") {
    return id === "companion" ? "block" : "allow";
  }
  if (id === "web-crawler" || id === "browser" || id === "dap-adapter") return "ask";
  return "allow";
}
