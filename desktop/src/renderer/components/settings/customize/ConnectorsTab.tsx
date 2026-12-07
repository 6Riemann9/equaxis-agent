import React, { useEffect, useMemo, useState } from "react";
import { Globe, Link2, Plus, Search, Shield, Terminal } from "lucide-react";
import type {
  ConnectorPolicyMap,
  McpServerEntry,
  ToolPolicyDecision
} from "@shared/protocol";
import { getDesktopClient } from "../../../lib/client";
import { useDesktopStore } from "../../../store/useDesktopStore";
import { SegmentedControl } from "../SettingsPrimitives";
import { ConnectorServerPolicyCard } from "./ConnectorServerPolicyCard";
import { getCustomizeNextMessageNotice, SavedNoticeBanner } from "./SavedNoticeBanner";
import {
  defaultDecisionForConnector,
  extractToolOverridesForServer,
  SERVER_ID_RE,
  type ConnectorCardDescriptor
} from "./connector-policy-helpers";

export const ConnectorsTab: React.FC = () => {
  const cwd = useDesktopStore((s) => s.cwd);
  const bootstrap = useDesktopStore((s) => s.bootstrap);
  const harnessSnapshot = useDesktopStore((s) => s.harnessSnapshot);
  const memoryStats = useDesktopStore((s) => s.memoryStats);
  const permissionMode = useDesktopStore((s) => s.permissionMode);
  const locale = useDesktopStore((s) => s.settings.appearance.locale);

  const isZh = locale === "zh";
  const api = getDesktopClient();

  const [query, setQuery] = useState("");
  const [policies, setPolicies] = useState<ConnectorPolicyMap>({});
  const [mcpServers, setMcpServers] = useState<McpServerEntry[]>([]);
  const [expandedServers, setExpandedServers] = useState<Record<string, boolean>>({});
  const [newServerName, setNewServerName] = useState("");
  const [newServerDecision, setNewServerDecision] = useState<ToolPolicyDecision>("ask");
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  const nextMessageNotice = getCustomizeNextMessageNotice(isZh);

  useEffect(() => {
    void api
      .connectorPoliciesGet()
      .then((res) => setPolicies(res ?? {}))
      .catch(() => undefined);
  }, [api]);

  useEffect(() => {
    if (!cwd) return;
    void api
      .mcpServersGet({ cwd })
      .then((res) => setMcpServers(res?.servers ?? []))
      .catch(() => undefined);
  }, [api, cwd]);

  useEffect(() => {
    if (!savedNotice) return;
    const timer = setTimeout(() => setSavedNotice(null), 4500);
    return () => clearTimeout(timer);
  }, [savedNotice]);

  const persistPolicies = async (next: ConnectorPolicyMap): Promise<boolean> => {
    const prev = policies;
    setPolicies(next);
    setSaving(true);
    setErrorMsg(null);
    setSavedNotice(null);
    try {
      const saved = await api.connectorPoliciesSet({ policies: next });
      setPolicies(saved ?? next);
      setSavedNotice(nextMessageNotice);
      return true;
    } catch (err) {
      setPolicies(prev);
      setErrorMsg(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const setBuiltinPolicy = async (key: string, decision: "default" | "ask" | "block") => {
    const next: ConnectorPolicyMap = { ...policies };
    if (decision === "default") {
      delete next[key];
    } else {
      next[key] = decision;
    }
    await persistPolicies(next);
  };

  const setConnectorDecision = async (id: string, decision: ToolPolicyDecision) => {
    await persistPolicies({ ...policies, [id]: decision });
  };

  const upsertToolRule = async (
    ruleKey: string,
    decision: ToolPolicyDecision
  ): Promise<boolean> => {
    return await persistPolicies({ ...policies, [ruleKey]: decision });
  };

  const deleteToolRule = async (ruleKey: string) => {
    const next: ConnectorPolicyMap = { ...policies };
    delete next[ruleKey];
    await persistPolicies(next);
  };

  const removeCustomServerRules = async (serverId: string) => {
    const next: ConnectorPolicyMap = {};
    for (const [k, v] of Object.entries(policies)) {
      if (k === serverId || k.startsWith(`${serverId}:`) || k.startsWith(`${serverId}/`)) {
        continue;
      }
      next[k] = v;
    }
    await persistPolicies(next);
  };

  const toggleExpand = (serverId: string) => {
    setExpandedServers((prev) => ({ ...prev, [serverId]: !prev[serverId] }));
  };

  const handleAddMcpServerPolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    const serverId = newServerName.trim();
    if (!serverId) return;
    if (!SERVER_ID_RE.test(serverId) || serverId.includes("..") || serverId.length > 140) {
      setErrorMsg(
        isZh
          ? `Server 名称非法：仅允许字母、数字、._-（禁止 .. 与空白）：${serverId}`
          : `Invalid server name (letters, digits, ._- only; no ".." or whitespace): ${serverId}`
      );
      return;
    }
    const ok = await persistPolicies({ ...policies, [serverId]: newServerDecision });
    if (ok) {
      setNewServerName("");
      setExpandedServers((prev) => ({ ...prev, [serverId]: true }));
    }
  };

  const builtinTools = [
    {
      key: "builtin:web-search",
      label: isZh ? "网页搜索" : "Web search",
      icon: <Globe className="h-4 w-4 text-[var(--accent-primary)]" />
    },
    {
      key: "builtin:web-fetch",
      label: isZh ? "网页抓取" : "Web fetch",
      icon: <Link2 className="h-4 w-4 text-[var(--accent-primary)]" />
    },
    {
      key: "builtin:shell",
      label: isZh ? "Shell 命令" : "Shell / Bash",
      icon: <Terminal className="h-4 w-4 text-[var(--accent-primary)]" />
    },
    {
      key: "builtin:file-write",
      label: isZh ? "工作区文件写入" : "File writes",
      icon: <Shield className="h-4 w-4 text-[var(--accent-primary)]" />
    }
  ].filter((item) => !query.trim() || item.label.toLowerCase().includes(query.trim().toLowerCase()));

  const connectorItems = useMemo(() => {
    const checks = harnessSnapshot?.doctor?.checks ?? [];
    const byId = new Map(checks.map((c) => [c.id, c]));
    const engineOk = Boolean(bootstrap?.engineHealth?.ok);
    const list: ConnectorCardDescriptor[] = [
      {
        id: "mcp-bridge",
        name: "MCP & Protocol Tools Bridge",
        status: byId.get("protocol-tools")?.ok === false ? "degraded" : "connected",
        tools: ["advisor_consult", "lsp_probe", "dap_probe"]
      },
      {
        id: "lsp-adapter",
        name: "LSP Language Server",
        status: byId.get("protocol-adapters")?.ok === false ? "degraded" : "configured",
        tools: ["lsp_probe", "diagnostics"]
      },
      {
        id: "dap-adapter",
        name: "DAP Debug Adapter",
        status: byId.get("protocol-adapters")?.ok === false ? "degraded" : "configured",
        tools: ["dap_probe", "breakpoints"]
      },
      {
        id: "memory-mcp",
        name: "File Memory & Wiki Store",
        status: byId.get("memory-port")?.ok === false ? "degraded" : "connected",
        subtitle: `${memoryStats?.totalMemories ?? 0} memories`,
        tools: ["memory"]
      },
      {
        id: "rust-native",
        name: "Equaxis Rust Native Engine",
        status: engineOk ? "connected" : "offline",
        tools: ["fs.tree", "fs.search", "git.diff", "pty.spawn"]
      },
      {
        id: "browser",
        name: "Managed / CDP Interactive Browser",
        status: "configured",
        tools: ["browser_action"]
      },
      {
        id: "web-crawler",
        name: "SSRF-Guarded Web Crawler",
        status: "configured",
        tools: ["web_crawl", "web_fetch"]
      },
      {
        id: "companion",
        name: "Equaxis Companion Extensions",
        status: byId.get("extension-contracts")?.ok === false ? "degraded" : "connected",
        tools: ["companion_submit_task", "tool_search"]
      }
    ];
    return list;
  }, [harnessSnapshot, bootstrap, memoryStats]);

  const builtinConnectorIds = useMemo(
    () => new Set(connectorItems.map((c) => c.id)),
    [connectorItems]
  );

  const mcpServerItems = useMemo(() => {
    const byId = new Map<string, ConnectorCardDescriptor>();
    for (const srv of mcpServers) {
      if (!srv?.name || builtinConnectorIds.has(srv.name) || byId.has(srv.name)) continue;
      const cmdLine =
        srv.transport === "http"
          ? srv.url ?? ""
          : [srv.command, ...(srv.args ?? [])].filter(Boolean).join(" ");
      byId.set(srv.name, {
        id: srv.name,
        name: srv.name,
        status: srv.enabled ? `${srv.scope} · ${srv.transport}` : "disabled",
        subtitle: cmdLine || undefined,
        tools: [],
        isMcp: true,
        isCustomPolicyOnly: false
      });
    }

    for (const key of Object.keys(policies)) {
      if (key.startsWith("builtin:")) continue;
      const colonIdx = key.indexOf(":");
      const slashIdx = key.indexOf("/");
      const sepIdx =
        colonIdx > 0 && slashIdx > 0
          ? Math.min(colonIdx, slashIdx)
          : Math.max(colonIdx, slashIdx);
      const serverId = sepIdx > 0 ? key.slice(0, sepIdx) : key;
      if (!serverId || serverId === "builtin" || builtinConnectorIds.has(serverId)) continue;
      if (!byId.has(serverId)) {
        byId.set(serverId, {
          id: serverId,
          name: serverId,
          status: "policy",
          tools: [],
          isMcp: true,
          isCustomPolicyOnly: true
        });
      }
    }

    return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
  }, [mcpServers, policies, builtinConnectorIds]);

  const matchesSearch = (item: ConnectorCardDescriptor): boolean => {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    if (item.id.toLowerCase().includes(q) || item.name.toLowerCase().includes(q)) return true;
    if (item.tools.some((t) => t.toLowerCase().includes(q))) return true;
    return extractToolOverridesForServer(policies, item.id).some((r) =>
      r.key.toLowerCase().includes(q)
    );
  };

  const filteredConnectors = connectorItems.filter(matchesSearch);
  const filteredMcpServers = mcpServerItems.filter(matchesSearch);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="relative min-w-[220px] flex-1">
          <Search className="pointer-events-none absolute top-2.5 left-3 h-3.5 w-3.5 text-[var(--text-muted)]" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={
              isZh
                ? "搜索内建工具、MCP Server 或工具规则..."
                : "Search built-in tools, MCP servers, or tool rules..."
            }
            className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] pr-3 pl-8 text-[12.5px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
          />
        </div>
        <span className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 font-mono text-[11px] text-[var(--text-secondary)]">
          mode: <strong className="text-[var(--accent-primary)]">{permissionMode}</strong>
        </span>
      </div>

      {errorMsg && (
        <div className="rounded-xl border border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] px-3.5 py-2 text-[12px] text-[var(--status-danger)]">
          {errorMsg}
        </div>
      )}

      <SavedNoticeBanner message={savedNotice} testId="connectors-saved-notice" />

      {/* Built-in tools section */}
      <section className="space-y-2.5">
        <h3 className="text-[12.5px] font-semibold text-[var(--text-secondary)]">
          {isZh ? "内建工具" : "Built-in tools"}
        </h3>
        <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/65">
          {builtinTools.map((tool) => {
            const raw = policies[tool.key];
            const current: "default" | "ask" | "block" =
              raw === "ask" ? "ask" : raw === "block" ? "block" : "default";
            return (
              <div
                key={tool.key}
                className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5"
              >
                <div className="flex items-center gap-2.5 text-[13px] font-medium text-[var(--text-primary)]">
                  {tool.icon}
                  <span>{tool.label}</span>
                </div>
                <SegmentedControl<"default" | "ask" | "block">
                  disabled={saving}
                  value={current}
                  onChange={(val) => void setBuiltinPolicy(tool.key, val)}
                  options={[
                    { value: "default", label: isZh ? "默认" : "Default" },
                    { value: "ask", label: isZh ? "总是询问" : "Always ask" },
                    { value: "block", label: isZh ? "禁止" : "Blocked" }
                  ]}
                />
              </div>
            );
          })}
        </div>
      </section>

      {/* MCP Servers (Server + per-tool overrides) */}
      <section className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-[12.5px] font-semibold text-[var(--text-secondary)]">
            {isZh
              ? "MCP Servers（支持按 Server 与按工具细粒度策略）"
              : "MCP Servers (Server & per-tool policies)"}
          </h3>
        </div>

        <form
          onSubmit={(e) => void handleAddMcpServerPolicy(e)}
          className="flex flex-wrap items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/45 px-3.5 py-2.5"
        >
          <input
            value={newServerName}
            onChange={(e) => setNewServerName(e.target.value)}
            disabled={saving}
            placeholder={
              isZh
                ? "添加 MCP Server 策略（如 github、postgres）"
                : "Add MCP server policy (e.g. github, postgres)"
            }
            className="h-8 min-w-[200px] flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)] disabled:opacity-50"
          />
          <SegmentedControl<ToolPolicyDecision>
            disabled={saving}
            value={newServerDecision}
            onChange={setNewServerDecision}
            options={[
              { value: "allow", label: "Allow" },
              { value: "ask", label: "Ask" },
              { value: "block", label: "Block" }
            ]}
          />
          <button
            type="submit"
            disabled={saving || !newServerName.trim()}
            className="inline-flex h-8 items-center gap-1 rounded-lg bg-[var(--accent-primary)] px-3 text-[12px] font-medium text-[var(--accent-ink)] hover:bg-[var(--accent-hover)] disabled:opacity-45"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>{isZh ? "添加 Server" : "Add Server"}</span>
          </button>
        </form>

        {filteredMcpServers.length > 0 && (
          <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/65">
            {filteredMcpServers.map((srv) => {
              const explicit = policies[srv.id];
              const decision: ToolPolicyDecision = explicit ?? "ask";
              const toolOverrides = extractToolOverridesForServer(policies, srv.id);
              return (
                <ConnectorServerPolicyCard
                  key={srv.id}
                  item={srv}
                  serverDecision={decision}
                  hasExplicitServerRule={explicit !== undefined}
                  toolOverrides={toolOverrides}
                  expanded={Boolean(expandedServers[srv.id])}
                  saving={saving}
                  isZh={isZh}
                  onToggleExpand={() => toggleExpand(srv.id)}
                  onChangeServerDecision={(val) => void setConnectorDecision(srv.id, val)}
                  onUpsertToolRule={upsertToolRule}
                  onDeleteToolRule={(ruleKey) => void deleteToolRule(ruleKey)}
                  onRemoveCustomServer={(serverId) => void removeCustomServerRules(serverId)}
                  onValidationError={(msg) => setErrorMsg(msg)}
                />
              );
            })}
          </div>
        )}
      </section>

      {/* Equaxis Runtime Connectors */}
      <section className="space-y-2.5">
        <h3 className="text-[12.5px] font-semibold text-[var(--text-secondary)]">
          {isZh ? "Equaxis 连接器与协议适配器" : "Equaxis Connectors & Protocol Bridges"}
        </h3>
        <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/65">
          {filteredConnectors.map((conn) => {
            const explicit = policies[conn.id];
            const decision = explicit ?? defaultDecisionForConnector(conn.id, permissionMode);
            const toolOverrides = extractToolOverridesForServer(policies, conn.id);
            return (
              <ConnectorServerPolicyCard
                key={conn.id}
                item={conn}
                serverDecision={decision}
                hasExplicitServerRule={explicit !== undefined}
                toolOverrides={toolOverrides}
                expanded={Boolean(expandedServers[conn.id])}
                saving={saving}
                isZh={isZh}
                onToggleExpand={() => toggleExpand(conn.id)}
                onChangeServerDecision={(val) => void setConnectorDecision(conn.id, val)}
                onUpsertToolRule={upsertToolRule}
                onDeleteToolRule={(ruleKey) => void deleteToolRule(ruleKey)}
                onValidationError={(msg) => setErrorMsg(msg)}
              />
            );
          })}
        </div>
      </section>
    </div>
  );
};
