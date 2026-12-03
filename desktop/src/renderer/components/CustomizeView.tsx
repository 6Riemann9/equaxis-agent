import React, { useEffect, useMemo, useState } from "react";
import {
  Activity,
  ArrowRight,
  BrainCircuit,
  Check,
  CheckCircle2,
  Copy,
  Database,
  Play,
  Plug,
  RefreshCw,
  Search,
  Shield,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  XCircle
} from "lucide-react";
import type {
  ConnectorPolicyMap,
  MemoryEntityDetail,
  PermissionMode,
  SlashCommandItem,
  ToolPolicyDecision
} from "@shared/protocol";
import { getDesktopClient } from "../lib/client";
import { useDesktopStore } from "../store/useDesktopStore";

type CustomizeTab = "connectors" | "skills" | "harness" | "memory";

interface ConnectorDescriptor {
  id: string;
  name: string;
  category: string;
  status: "connected" | "degraded" | "offline" | "configured";
  detail: string;
  tools: string[];
}

function defaultDecisionForConnector(
  id: string,
  permissionMode: PermissionMode
): ToolPolicyDecision {
  if (permissionMode === "plan") {
    if (id === "rust-native" || id === "web-crawler" || id === "memory-mcp") return "allow";
    return "block";
  }
  if (permissionMode === "dontAsk") {
    return id === "web-crawler" || id === "companion" ? "block" : "allow";
  }
  if (id === "web-crawler" || id === "dap-adapter") return "ask";
  return "allow";
}

function parseAdapterStatus(detail: string, kind: "lsp" | "dap"): {
  status: "connected" | "degraded" | "offline";
  text: string;
} {
  const regex = new RegExp(`${kind}=([^;]+)`, "i");
  const match = regex.exec(detail);
  const snippet = match ? match[1].trim() : detail;
  if (/available\b/i.test(snippet) && !/unavailable/i.test(snippet)) {
    return { status: "connected", text: snippet };
  }
  if (/skipped|unconfigured/i.test(snippet)) {
    return { status: "offline", text: snippet };
  }
  return { status: "degraded", text: snippet || "not detected" };
}

export const CustomizeView: React.FC = () => {
  const locale = useDesktopStore((s) => s.locale);
  const cwd = useDesktopStore((s) => s.cwd);
  const bootstrap = useDesktopStore((s) => s.bootstrap);
  const permissionMode = useDesktopStore((s) => s.permissionMode);
  const slashCommands = useDesktopStore((s) => s.slashCommands);
  const harnessSnapshot = useDesktopStore((s) => s.harnessSnapshot);
  const memoryStats = useDesktopStore((s) => s.memoryStats);
  const memoryResults = useDesktopStore((s) => s.memoryResults);
  const memoryGraph = useDesktopStore((s) => s.memoryGraph);

  const refreshGovernance = useDesktopStore((s) => s.refreshGovernance);
  const searchMemory = useDesktopStore((s) => s.searchMemory);
  const setComposerDraft = useDesktopStore((s) => s.setComposerDraft);
  const sendPrompt = useDesktopStore((s) => s.sendPrompt);
  const setTopMode = useDesktopStore((s) => s.setTopMode);
  const setSidebarView = useDesktopStore((s) => s.setSidebarView);
  const openPane = useDesktopStore((s) => s.openPane);
  const setSettingsOpen = useDesktopStore((s) => s.setSettingsOpen);

  const isZh = locale === "zh";
  const [activeTab, setActiveTab] = useState<CustomizeTab>("connectors");
  const [refreshing, setRefreshing] = useState(false);

  // Connectors 服务端持久化治理策略
  const [policyOverrides, setPolicyOverrides] = useState<ConnectorPolicyMap>({});
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [policyError, setPolicyError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void getDesktopClient()
      .connectorPoliciesGet()
      .then((policies) => {
        if (!cancelled) {
          setPolicyOverrides(policies ?? {});
          setPolicyError(null);
        }
      })
      .catch(() => {
        // 首次缺失或桥接未就绪时保留默认策略视图
      });
    return () => {
      cancelled = true;
    };
  }, [cwd]);

  const updatePolicyOverride = async (connectorId: string, decision: ToolPolicyDecision) => {
    const prev = policyOverrides;
    const next: ConnectorPolicyMap = { ...policyOverrides, [connectorId]: decision };
    setPolicyOverrides(next);
    setSavingPolicy(true);
    setPolicyError(null);
    try {
      const saved = await getDesktopClient().connectorPoliciesSet({ policies: next });
      setPolicyOverrides(saved ?? next);
    } catch (err) {
      setPolicyOverrides(prev);
      setPolicyError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingPolicy(false);
    }
  };

  // Skills & Commands 状态
  const [skillFilter, setSkillFilter] = useState<string>("");
  const [sourceFilter, setSourceFilter] = useState<"all" | SlashCommandItem["source"]>("all");

  // Harness 状态
  const [doctorFilter, setDoctorFilter] = useState<"all" | "fail">("all");
  const [copiedPolicy, setCopiedPolicy] = useState(false);

  // Memory & Knowledge Graph 状态
  const [memQuery, setMemQuery] = useState("");
  const [searchingMem, setSearchingMem] = useState(false);
  const [selectedEntity, setSelectedEntity] = useState<string | null>(null);
  const [entityTrail, setEntityTrail] = useState<string[]>([]);
  const [entityDetail, setEntityDetail] = useState<MemoryEntityDetail | null>(null);
  const [loadingEntity, setLoadingEntity] = useState(false);

  useEffect(() => {
    if (!cwd) return;
    void refreshGovernance(cwd);
  }, [cwd, refreshGovernance]);

  const handleRefresh = async () => {
    if (!cwd || refreshing) return;
    setRefreshing(true);
    try {
      await refreshGovernance(cwd);
    } finally {
      setRefreshing(false);
    }
  };

  // 组装探测到的 MCP / Protocol / Extension 连接器清单
  const connectors = useMemo<ConnectorDescriptor[]>(() => {
    const checks = harnessSnapshot?.doctor?.checks ?? [];
    const byId = new Map(checks.map((c) => [c.id, c]));
    const adapterDetail = byId.get("protocol-adapters")?.detail ?? "";
    const protocolToolsDetail = byId.get("protocol-tools")?.detail ?? "";
    const extDetail = byId.get("extension-contracts")?.detail ?? "";
    const memoryDetail = byId.get("memory-store")?.detail ?? "";

    const lsp = parseAdapterStatus(adapterDetail, "lsp");
    const dap = parseAdapterStatus(adapterDetail, "dap");
    const engineOk = Boolean(bootstrap?.engineHealth?.ok);

    return [
      {
        id: "mcp-bridge",
        name: "MCP & Protocol Tools Bridge",
        category: "MCP / Tool Protocol",
        status: byId.get("protocol-tools")?.ok === false ? "degraded" : "connected",
        detail:
          protocolToolsDetail ||
          (isZh ? "协议适配器延迟懒加载就绪" : "Lazy protocol adapter bridge ready"),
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
        detail:
          memoryDetail ||
          `${memoryStats?.backend ?? "file"} · ${memoryStats?.totalMemories ?? 0} notes & wiki`,
        tools: ["memory"]
      },
      {
        id: "rust-native",
        name: "Equaxis Rust Native Engine",
        category: "FS / Git / ConPTY",
        status: engineOk ? "connected" : "offline",
        detail: engineOk
          ? `v${bootstrap?.engineHealth?.version ?? "0.6.0"} (${bootstrap?.engineHealth?.latencyMs ?? 0}ms)`
          : bootstrap?.engineHealth?.error || "equaxis-native unavailable",
        tools: ["fs.tree", "fs.search", "fs.write", "git.diff", "pty.spawn"]
      },
      {
        id: "web-crawler",
        name: "SSRF-Guarded Web Crawler",
        category: "Network / Fetch",
        status: "configured",
        detail: isZh
          ? "已启用 DNS 重绑定与内网 IP 段阻断"
          : "Protected by private-IP & DNS rebinding guards",
        tools: ["web_crawl", "web_fetch"]
      },
      {
        id: "companion",
        name: "Equaxis Companion Extensions",
        category: "Pi 1.3.0 Contracts",
        status: byId.get("extension-contracts")?.ok === false ? "degraded" : "connected",
        detail:
          extDetail ||
          `${harnessSnapshot?.runtime?.activeExtensions ?? 0} active extensions`,
        tools: ["companion_submit_task", "companion_topology", "tool_search", "tool_schedule"]
      }
    ];
  }, [harnessSnapshot, bootstrap, memoryStats, isZh]);

  // Skills & Commands 过滤
  const filteredCommands = useMemo(() => {
    const q = skillFilter.trim().toLowerCase();
    return slashCommands.filter((cmd) => {
      if (sourceFilter !== "all" && cmd.source !== sourceFilter) return false;
      if (!q) return true;
      return (
        cmd.name.toLowerCase().includes(q) ||
        cmd.description.toLowerCase().includes(q)
      );
    });
  }, [slashCommands, skillFilter, sourceFilter]);

  const commandSourceCounts = useMemo(() => {
    const counts: Record<string, number> = {
      all: slashCommands.length,
      skill: 0,
      prompt: 0,
      extension: 0,
      builtin: 0
    };
    for (const c of slashCommands) {
      counts[c.source] = (counts[c.source] ?? 0) + 1;
    }
    return counts;
  }, [slashCommands]);

  const handleTryCommand = (cmd: SlashCommandItem, runImmediately: boolean) => {
    const text = `/${cmd.name}${runImmediately ? "" : " "}`;
    setSidebarView("sessions");
    setTopMode("code");
    openPane("chat");
    if (runImmediately) {
      void sendPrompt(text.trim(), []);
    } else {
      setComposerDraft(text);
    }
  };

  // Doctor 检查统计
  const doctorChecks = harnessSnapshot?.doctor?.checks ?? [];
  const doctorPassCount = useMemo(
    () => doctorChecks.filter((c) => c.ok).length,
    [doctorChecks]
  );
  const visibleDoctorChecks = useMemo(
    () => (doctorFilter === "fail" ? doctorChecks.filter((c) => !c.ok) : doctorChecks),
    [doctorChecks, doctorFilter]
  );

  // Knowledge Graph 节点点击钻取
  const inspectEntity = async (entityName: string, pushTrail = true) => {
    if (!cwd || !entityName) return;
    setSelectedEntity(entityName);
    if (pushTrail) {
      setEntityTrail((prev) =>
        prev[prev.length - 1] === entityName ? prev : [...prev.slice(-7), entityName]
      );
    }
    setLoadingEntity(true);
    try {
      const detail = await getDesktopClient().memoryEntity({ cwd, entity: entityName });
      setEntityDetail(detail);
    } catch {
      setEntityDetail(null);
    } finally {
      setLoadingEntity(false);
    }
  };

  // 如果已有图谱且尚未选中节点，默认选中度最高的中心节点
  const activeFocalId = useMemo(() => {
    if (selectedEntity) return selectedEntity;
    return memoryGraph?.nodes?.[0]?.id ?? null;
  }, [selectedEntity, memoryGraph]);

  // 暖炭画布 + 陶土橙中心节点 / 暖灰边 布局计算
  const graphLayout = useMemo(() => {
    const rawNodes = (memoryGraph?.nodes ?? []).slice(0, 26);
    const edges = memoryGraph?.edges ?? [];
    const width = 560;
    const height = 340;
    const cx = width / 2;
    const cy = height / 2;

    // 把当前焦点节点置为居中核心节点
    const focalIndex = activeFocalId
      ? rawNodes.findIndex((n) => n.id === activeFocalId)
      : 0;
    const orderedNodes = [...rawNodes];
    if (focalIndex > 0) {
      const [focal] = orderedNodes.splice(focalIndex, 1);
      orderedNodes.unshift(focal);
    }

    const coords = new Map<string, { x: number; y: number }>();
    orderedNodes.forEach((node, idx) => {
      if (idx === 0) {
        coords.set(node.id, { x: cx, y: cy });
        return;
      }
      const ring = idx <= 8 ? 1 : 2;
      const ringCount =
        ring === 1 ? Math.min(8, orderedNodes.length - 1) : Math.max(1, orderedNodes.length - 9);
      const indexInRing = ring === 1 ? idx - 1 : idx - 9;
      const angle = (indexInRing / ringCount) * Math.PI * 2 - Math.PI / 2;
      const rx = ring === 1 ? 124 : 226;
      const ry = ring === 1 ? 86 : 136;
      coords.set(node.id, {
        x: cx + Math.cos(angle) * rx,
        y: cy + Math.sin(angle) * ry
      });
    });

    return { width, height, nodes: orderedNodes, edges, coords };
  }, [memoryGraph, activeFocalId]);

  const handleSearchMemory = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = memQuery.trim();
    if (!q || searchingMem) return;
    setSearchingMem(true);
    try {
      await searchMemory(q);
    } finally {
      setSearchingMem(false);
    }
  };

  const handleCopyPolicyFingerprint = async () => {
    const val = harnessSnapshot?.policyRuleVersion;
    if (!val) return;
    try {
      await navigator.clipboard.writeText(val);
      setCopiedPolicy(true);
      window.setTimeout(() => setCopiedPolicy(false), 1600);
    } catch {
      // ignore clipboard errors
    }
  };

  const tabs: Array<{
    id: CustomizeTab;
    labelZh: string;
    labelEn: string;
    icon: React.FC<{ className?: string }>;
  }> = [
    { id: "connectors", labelZh: "Connectors (MCP)", labelEn: "Connectors (MCP)", icon: Plug },
    { id: "skills", labelZh: "Skills & Commands", labelEn: "Skills & Commands", icon: Sparkles },
    { id: "harness", labelZh: "Equaxis Harness", labelEn: "Equaxis Harness", icon: ShieldCheck },
    {
      id: "memory",
      labelZh: "Memory & Knowledge Graph",
      labelEn: "Memory & Knowledge Graph",
      icon: BrainCircuit
    }
  ];

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-[var(--bg-canvas)]">
      {/* 顶部标题 + 4 个清晰暖色子标签 */}
      <div className="shrink-0 border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)]/60 px-6 pt-6 pb-0">
        <div className="mx-auto max-w-6xl">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <div className="flex items-center gap-2.5">
                <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-[var(--accent-soft)] text-[var(--accent-primary)]">
                  <SlidersHorizontal className="h-4.5 w-4.5" />
                </span>
                <h1 className="font-display-equaxis text-[25px] font-semibold tracking-tight text-[var(--text-primary)]">
                  {isZh ? "Customize · 扩展、治理与知识图谱" : "Customize"}
                </h1>
              </div>
              <p className="mt-1 text-[12.5px] text-[var(--text-secondary)]">
                {isZh
                  ? "管理 MCP 连接器权限、斜杠技能、23 项 Equaxis Harness 体检与长期记忆知识图谱。"
                  : "Manage MCP connectors, slash skills, 23-point Equaxis Harness diagnostics, and long-term Knowledge Graph."}
              </p>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handleRefresh()}
                disabled={refreshing}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
                <span>{isZh ? "刷新探测" : "Refresh"}</span>
              </button>
            </div>
          </div>

          <div className="mt-5 flex flex-wrap gap-1.5">
            {tabs.map((tab) => {
              const Icon = tab.icon;
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveTab(tab.id)}
                  className={`relative inline-flex items-center gap-2 rounded-t-xl border-b-2 px-3.5 py-2.5 text-[12.5px] font-medium transition-colors ${
                    active
                      ? "border-[var(--accent-primary)] bg-[var(--bg-canvas)] text-[var(--text-primary)]"
                      : "border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <Icon
                    className={`h-3.5 w-3.5 ${
                      active ? "text-[var(--accent-primary)]" : "text-[var(--text-muted)]"
                    }`}
                  />
                  <span>{isZh ? tab.labelZh : tab.labelEn}</span>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* 子标签主内容区 */}
      <div className="flex-1 overflow-y-auto px-6 py-6">
        <div className="mx-auto max-w-6xl">
          {/* 1. Connectors (MCP) */}
          {activeTab === "connectors" && (
            <div className="space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3.5">
                <div className="flex items-center gap-3">
                  <Shield className="h-4.5 w-4.5 text-[var(--accent-primary)]" />
                  <div className="text-[12.5px]">
                    <span className="font-medium text-[var(--text-primary)]">
                      {isZh ? "当前全局权限模式：" : "Active permission mode: "}
                    </span>
                    <span className="rounded-md bg-[var(--accent-soft)] px-2 py-0.5 font-mono text-[11.5px] font-semibold text-[var(--accent-primary)]">
                      {permissionMode}
                    </span>
                    <span className="ml-2 text-[var(--text-muted)]">
                      {isZh
                        ? "下方连接器策略已实时持久化至服务端（~/.equaxis/desktop-connector-policies.json）并下发到 Pi 运行时（变更后将在下次发信时自动热重启会话生效）；全局权限模式（如 Plan 拦截写入）仍作为最高确定性守卫。"
                        : "Connector policies persist server-side (~/.equaxis/desktop-connector-policies.json) and propagate to Pi runtime (auto-restarting session on next prompt); global permission mode remains the deterministic top guardrail."}
                    </span>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setSettingsOpen(true)}
                  className="rounded-lg border border-[var(--border-subtle)] px-3 py-1 text-[12px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                >
                  {isZh ? "调整权限设置" : "Permission Settings"}
                </button>
              </div>

              {policyError && (
                <div className="rounded-xl border border-rose-500/35 bg-rose-500/10 px-4 py-2 text-[12px] text-rose-300">
                  {policyError}
                </div>
              )}

              <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
                {connectors.map((conn) => {
                  const decision =
                    policyOverrides[conn.id] ??
                    defaultDecisionForConnector(conn.id, permissionMode);
                  const statusColor =
                    conn.status === "connected"
                      ? "bg-emerald-500/15 text-emerald-400 border-emerald-500/30"
                      : conn.status === "configured"
                        ? "bg-[var(--accent-soft)] text-[var(--accent-primary)] border-[var(--accent-primary)]/30"
                        : conn.status === "degraded"
                          ? "bg-amber-500/15 text-amber-300 border-amber-500/30"
                          : "bg-[var(--bg-elevated)] text-[var(--text-muted)] border-[var(--border-subtle)]";

                  return (
                    <div
                      key={conn.id}
                      className="flex flex-col justify-between rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4"
                    >
                      <div>
                        <div className="flex items-start justify-between gap-2">
                          <div>
                            <div className="text-[10.5px] font-medium uppercase tracking-wider text-[var(--text-muted)]">
                              {conn.category}
                            </div>
                            <h3 className="mt-0.5 text-[14.5px] font-semibold text-[var(--text-primary)]">
                              {conn.name}
                            </h3>
                          </div>
                          <span
                            className={`rounded-full border px-2.5 py-0.5 font-mono text-[10.5px] font-medium ${statusColor}`}
                          >
                            {conn.status}
                          </span>
                        </div>

                        <p className="mt-2 font-mono text-[11.5px] leading-relaxed break-all text-[var(--text-secondary)]">
                          {conn.detail}
                        </p>

                        <div className="mt-3 flex flex-wrap gap-1.5">
                          {conn.tools.map((tool) => (
                            <span
                              key={tool}
                              className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]"
                            >
                              {tool}
                            </span>
                          ))}
                        </div>
                      </div>

                      {/* Allow / Ask / Block 服务端持久化治理分段按钮 */}
                      <div className="mt-4 flex items-center justify-between border-t border-[var(--border-subtle)] pt-3">
                        <span className="text-[11.5px] text-[var(--text-muted)]">
                          {isZh ? "调用治理策略（已持久化）" : "Policy Override"}
                        </span>
                        <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5">
                          {(
                            [
                              {
                                val: "allow",
                                labelZh: "Allow 放行",
                                labelEn: "Allow",
                                activeCls: "bg-emerald-500/20 text-emerald-300"
                              },
                              {
                                val: "ask",
                                labelZh: "Ask 审批",
                                labelEn: "Ask",
                                activeCls: "bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                              },
                              {
                                val: "block",
                                labelZh: "Block 拦截",
                                labelEn: "Block",
                                activeCls: "bg-rose-500/20 text-rose-300"
                              }
                            ] as const
                          ).map((opt) => (
                            <button
                              key={opt.val}
                              type="button"
                              disabled={savingPolicy}
                              onClick={() => void updatePolicyOverride(conn.id, opt.val)}
                              className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors ${
                                decision === opt.val
                                  ? opt.activeCls
                                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                              }`}
                            >
                              {isZh ? opt.labelZh : opt.labelEn}
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* 2. Skills & Commands */}
          {activeTab === "skills" && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="relative min-w-[240px] flex-1">
                  <Search className="pointer-events-none absolute top-2.5 left-3 h-4 w-4 text-[var(--text-muted)]" />
                  <input
                    value={skillFilter}
                    onChange={(e) => setSkillFilter(e.target.value)}
                    placeholder={
                      isZh
                        ? "搜索工作区 Skill、Prompt 或扩展斜杠命令..."
                        : "Filter skills, prompts, and extension commands..."
                    }
                    className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-input)] pr-3 pl-9 text-[13px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
                  />
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {(["all", "skill", "prompt", "extension", "builtin"] as const).map(
                    (src) => (
                      <button
                        key={src}
                        type="button"
                        onClick={() => setSourceFilter(src)}
                        className={`rounded-lg px-2.5 py-1.5 text-[11.5px] font-medium capitalize transition-colors ${
                          sourceFilter === src
                            ? "bg-[var(--bg-active)] text-[var(--accent-primary)]"
                            : "border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        {src}{" "}
                        <span className="tabular-nums font-mono text-[10px] opacity-75">
                          ({commandSourceCounts[src] ?? 0})
                        </span>
                      </button>
                    )
                  )}
                </div>
              </div>

              {filteredCommands.length === 0 ? (
                <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)]/50 px-6 py-12 text-center">
                  <Terminal className="mx-auto mb-2.5 h-8 w-8 text-[var(--text-muted)]" />
                  <p className="text-[13.5px] text-[var(--text-secondary)]">
                    {isZh
                      ? "未找到匹配的斜杠命令或 Skill"
                      : "No matching skills or slash commands found"}
                  </p>
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  {filteredCommands.map((cmd) => (
                    <div
                      key={`${cmd.source}-${cmd.name}`}
                      className="flex items-start justify-between gap-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 transition-colors hover:border-[var(--border-strong)]"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-[13.5px] font-semibold text-[var(--accent-primary)]">
                            /{cmd.name}
                          </span>
                          <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.2 font-mono text-[10px] text-[var(--text-muted)]">
                            {cmd.source}
                          </span>
                        </div>
                        <p className="mt-1.5 text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
                          {cmd.description || (isZh ? "扩展提供的斜杠指令" : "Workspace slash command")}
                        </p>
                      </div>

                      <div className="flex shrink-0 flex-col gap-1.5">
                        <button
                          type="button"
                          onClick={() => handleTryCommand(cmd, false)}
                          className="inline-flex items-center justify-center gap-1 rounded-lg bg-[var(--accent-primary)] px-2.5 py-1 text-[11.5px] font-medium text-white transition-colors hover:bg-[var(--accent-hover)]"
                        >
                          <ArrowRight className="h-3 w-3" />
                          <span>{isZh ? "一键试用" : "Try"}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => handleTryCommand(cmd, true)}
                          className="inline-flex items-center justify-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                        >
                          <Play className="h-2.5 w-2.5 text-[var(--accent-primary)]" />
                          <span>{isZh ? "直接执行" : "Run"}</span>
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* 3. Equaxis Harness (23 项 Doctor 检查 + Profile + Reliability + Policy Fingerprint + Trace/Eval) */}
          {activeTab === "harness" && (
            <div className="space-y-5">
              {/* 核心指纹与指标卡 */}
              <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
                <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
                  <div className="text-[11.5px] text-[var(--text-muted)]">
                    {isZh ? "Runtime Profile & 可靠性模式" : "Profile & Reliability Mode"}
                  </div>
                  <div className="mt-1.5 flex items-center gap-2 font-mono text-[15px] font-semibold text-[var(--text-primary)]">
                    <span>{harnessSnapshot?.profile ?? "standard"}</span>
                    <span className="text-[var(--text-muted)]">·</span>
                    <span className="text-[var(--accent-primary)]">
                      {harnessSnapshot?.reliabilityMode ?? "enforce"}
                    </span>
                  </div>
                  <div className="mt-1 text-[11px] text-[var(--text-muted)]">
                    {harnessSnapshot?.runtime?.activeExtensions ?? 0}{" "}
                    {isZh ? "个扩展激活" : "active extensions"}
                  </div>
                </div>

                <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
                  <div className="flex items-center justify-between text-[11.5px] text-[var(--text-muted)]">
                    <span>Policy Rule Version</span>
                    <button
                      type="button"
                      onClick={() => void handleCopyPolicyFingerprint()}
                      className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      {copiedPolicy ? (
                        <>
                          <Check className="h-3 w-3 text-emerald-400" />
                          <span>{isZh ? "已复制" : "Copied"}</span>
                        </>
                      ) : (
                        <>
                          <Copy className="h-3 w-3" />
                          <span>{isZh ? "复制指纹" : "Copy"}</span>
                        </>
                      )}
                    </button>
                  </div>
                  <div className="mt-1.5 truncate font-mono text-[14px] font-semibold text-[var(--accent-primary)]">
                    {harnessSnapshot?.policyRuleVersion ?? "v1"}
                  </div>
                  <div className="mt-1 text-[11px] text-[var(--text-muted)]">
                    {isZh ? "确定性策略配置哈希指纹" : "Deterministic policy hash"}
                  </div>
                </div>

                <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
                  <div className="text-[11.5px] text-[var(--text-muted)]">
                    {isZh ? "Trace 审计与成本" : "Trace & Cost"}
                  </div>
                  <div className="tabular-nums mt-1.5 font-mono text-[15px] font-semibold text-[var(--text-primary)]">
                    {harnessSnapshot?.runtime?.traceCount ?? 0} traces
                    {typeof harnessSnapshot?.runtime?.costUsd === "number"
                      ? ` · $${harnessSnapshot.runtime.costUsd.toFixed(3)}`
                      : ""}
                  </div>
                  <div className="mt-1 text-[11px] text-[var(--text-muted)]">
                    {harnessSnapshot?.runtime?.approvalsPending ?? 0}{" "}
                    {isZh ? "条挂起审批" : "pending approvals"}
                  </div>
                </div>

                <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
                  <div className="text-[11.5px] text-[var(--text-muted)]">
                    {isZh ? "Eval 闭环统计" : "Eval Statistics"}
                  </div>
                  <div className="tabular-nums mt-1.5 font-mono text-[15px] font-semibold text-emerald-400">
                    {typeof harnessSnapshot?.eval?.successRate === "number"
                      ? `${Math.round(harnessSnapshot.eval.successRate * 100)}%`
                      : "N/A"}
                  </div>
                  <div className="tabular-nums mt-1 text-[11px] text-[var(--text-muted)]">
                    {harnessSnapshot?.eval?.samples ?? 0} samples
                    {typeof harnessSnapshot?.eval?.avgLatencyMs === "number"
                      ? ` · avg ${harnessSnapshot.eval.avgLatencyMs}ms`
                      : ""}
                  </div>
                </div>
              </div>

              {/* 23 项 Doctor 检查完整列表 */}
              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5">
                <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5">
                    <Activity className="h-4.5 w-4.5 text-[var(--accent-primary)]" />
                    <h2 className="text-[15px] font-semibold text-[var(--text-primary)]">
                      {isZh
                        ? `Equaxis Doctor 检查 (${doctorPassCount} / ${doctorChecks.length} PASS)`
                        : `Equaxis Doctor Checks (${doctorPassCount} / ${doctorChecks.length} PASS)`}
                    </h2>
                    <span
                      className={`rounded-full px-2.5 py-0.5 font-mono text-[10.5px] font-semibold ${
                        harnessSnapshot?.doctor?.ok
                          ? "bg-emerald-500/15 text-emerald-400"
                          : "bg-amber-500/15 text-amber-300"
                      }`}
                    >
                      {harnessSnapshot?.doctor?.ok ? "READY" : "ATTENTION"}
                    </span>
                  </div>

                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setDoctorFilter("all")}
                      className={`rounded-lg px-2.5 py-1 text-[11.5px] ${
                        doctorFilter === "all"
                          ? "bg-[var(--bg-active)] text-[var(--accent-primary)]"
                          : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                      }`}
                    >
                      {isZh ? `全部 (${doctorChecks.length})` : `All (${doctorChecks.length})`}
                    </button>
                    <button
                      type="button"
                      onClick={() => setDoctorFilter("fail")}
                      className={`rounded-lg px-2.5 py-1 text-[11.5px] ${
                        doctorFilter === "fail"
                          ? "bg-rose-500/15 text-rose-300"
                          : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                      }`}
                    >
                      {isZh
                        ? `仅异常 (${doctorChecks.length - doctorPassCount})`
                        : `Failed (${doctorChecks.length - doctorPassCount})`}
                    </button>
                  </div>
                </div>

                {visibleDoctorChecks.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-[var(--border-subtle)] py-8 text-center text-[12.5px] text-[var(--text-muted)]">
                    {doctorChecks.length === 0
                      ? isZh
                        ? "正在等待 Harness 快照..."
                        : "Waiting for Harness snapshot..."
                      : isZh
                        ? "全部 Doctor 检查项均已通过"
                        : "All Doctor checks passed"}
                  </div>
                ) : (
                  <div className="divide-y divide-[var(--border-subtle)] overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/50">
                    {visibleDoctorChecks.map((chk, idx) => (
                      <div
                        key={chk.id || `${chk.label}-${idx}`}
                        className="flex flex-col gap-1 px-3.5 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
                      >
                        <div className="flex min-w-0 items-center gap-2.5">
                          <span className="tabular-nums w-6 shrink-0 font-mono text-[10.5px] text-[var(--text-muted)]">
                            #{String(idx + 1).padStart(2, "0")}
                          </span>
                          {chk.ok ? (
                            <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
                          ) : (
                            <XCircle className="h-4 w-4 shrink-0 text-rose-400" />
                          )}
                          <span className="text-[12.5px] font-medium text-[var(--text-primary)]">
                            {chk.label}
                          </span>
                        </div>
                        <span className="font-mono text-[11.5px] break-all text-[var(--text-secondary)] sm:text-right">
                          {chk.detail}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* 4. Memory & Knowledge Graph */}
          {activeTab === "memory" && (
            <div className="space-y-5">
              {/* 顶部记忆统计与即时搜索 */}
              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Database className="h-4.5 w-4.5 text-[var(--accent-primary)]" />
                    <h2 className="text-[15px] font-semibold text-[var(--text-primary)]">
                      {isZh ? "长期记忆检索" : "Long-Term Memory Search"}
                    </h2>
                  </div>

                  {memoryStats && (
                    <div className="tabular-nums flex items-center gap-2 font-mono text-[11.5px] text-[var(--text-secondary)]">
                      <span className="rounded-md bg-[var(--bg-canvas)] px-2 py-0.5">
                        {memoryStats.backend}
                      </span>
                      <span>{memoryStats.totalMemories} memories</span>
                      <span>·</span>
                      <span>{memoryStats.totalEntities} entities</span>
                      <span>·</span>
                      <span>{memoryStats.totalFacts} facts</span>
                      <span>·</span>
                      <span>{memoryStats.wings} wings</span>
                    </div>
                  )}
                </div>

                <form onSubmit={(e) => void handleSearchMemory(e)} className="flex gap-2">
                  <div className="relative flex-1">
                    <Search className="pointer-events-none absolute top-2.5 left-3 h-4 w-4 text-[var(--text-muted)]" />
                    <input
                      value={memQuery}
                      onChange={(e) => setMemQuery(e.target.value)}
                      placeholder={
                        isZh
                          ? "输入关键词即时检索记忆笔记与 Wiki (notes & wiki)..."
                          : "Search memory notes & wiki by topic, module, or decision..."
                      }
                      className="h-9 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-input)] pr-3 pl-9 text-[13px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={searchingMem || !memQuery.trim()}
                    className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-[var(--accent-primary)] px-4 text-[12.5px] font-medium text-white transition-colors hover:bg-[var(--accent-hover)] disabled:opacity-50"
                  >
                    <span>{searchingMem ? (isZh ? "检索中..." : "Searching...") : isZh ? "检索" : "Search"}</span>
                  </button>
                </form>

                {memoryResults.length > 0 && (
                  <div className="mt-4 grid max-h-64 grid-cols-1 gap-2.5 overflow-y-auto md:grid-cols-2">
                    {memoryResults.map((item) => (
                      <div
                        key={item.id}
                        className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-3"
                      >
                        <div className="flex items-center justify-between gap-2 text-[10.5px]">
                          <span className="font-mono text-[var(--accent-primary)]">
                            {[item.wing, item.room, item.hall].filter(Boolean).join(" / ") ||
                              "drawer"}
                          </span>
                          {typeof item.score === "number" && (
                            <span className="tabular-nums font-mono text-[var(--text-muted)]">
                              score {item.score.toFixed(2)}
                            </span>
                          )}
                        </div>
                        <p className="mt-1.5 line-clamp-3 text-[12px] leading-relaxed text-[var(--text-primary)]">
                          {item.content}
                        </p>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* 交互式 SVG 知识图谱（暖炭画布 + 陶土橙中心节点/暖灰边）+ 实体三元组钻取 */}
              <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
                <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 lg:col-span-7">
                  <div className="mb-3 flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <BrainCircuit className="h-4.5 w-4.5 text-[var(--accent-primary)]" />
                      <h3 className="text-[14.5px] font-semibold text-[var(--text-primary)]">
                        {isZh
                          ? "交互式知识图谱（点击节点钻取关系）"
                          : "Interactive Knowledge Graph"}
                      </h3>
                    </div>
                    <span className="tabular-nums font-mono text-[11px] text-[var(--text-muted)]">
                      {graphLayout.nodes.length} nodes · {graphLayout.edges.length} edges
                    </span>
                  </div>

                  {graphLayout.nodes.length === 0 ? (
                    <div className="flex h-72 flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-chrome)] text-center">
                      <ShieldAlert className="mb-2 h-7 w-7 text-[var(--text-muted)]" />
                      <p className="text-[12.5px] text-[var(--text-secondary)]">
                        {isZh
                          ? "当前工作区尚未沉淀知识图谱三元组事实"
                          : "No knowledge graph triples recorded in this workspace yet"}
                      </p>
                    </div>
                  ) : (
                    <div className="overflow-hidden rounded-xl border border-[var(--border-strong)] bg-[var(--bg-chrome)]">
                      <svg
                        viewBox={`0 0 ${graphLayout.width} ${graphLayout.height}`}
                        className="h-[340px] w-full select-none"
                      >
                        <defs>
                          <radialGradient id="equaxis-node-glow" cx="50%" cy="50%" r="50%">
                            <stop offset="0%" stopColor="var(--accent-primary)" stopOpacity="0.42" />
                            <stop offset="100%" stopColor="var(--accent-primary)" stopOpacity="0" />
                          </radialGradient>
                        </defs>

                        {/* 关联边：选中焦点关联边使用品牌强调色高亮 */}
                        {graphLayout.edges.map((edge, idx) => {
                          const p1 = graphLayout.coords.get(edge.source);
                          const p2 = graphLayout.coords.get(edge.target);
                          if (!p1 || !p2) return null;
                          const highlighted =
                            activeFocalId === edge.source || activeFocalId === edge.target;
                          return (
                            <g key={`${edge.source}-${edge.target}-${idx}`}>
                              <line
                                x1={p1.x}
                                y1={p1.y}
                                x2={p2.x}
                                y2={p2.y}
                                stroke={
                                  highlighted
                                    ? "var(--accent-primary)"
                                    : "var(--border-strong)"
                                }
                                strokeWidth={highlighted ? 1.75 : 1}
                                strokeOpacity={highlighted ? 0.92 : 0.72}
                              />
                              {highlighted && (
                                <text
                                  x={(p1.x + p2.x) / 2}
                                  y={(p1.y + p2.y) / 2 - 4}
                                  textAnchor="middle"
                                  fill="var(--accent-primary)"
                                  fontSize="8.5"
                                  fontFamily="JetBrains Mono, monospace"
                                >
                                  {edge.predicate}
                                </text>
                              )}
                            </g>
                          );
                        })}

                        {/* 节点：中心/选中节点高亮，其余中性石板色 */}
                        {graphLayout.nodes.map((node, idx) => {
                          const pos = graphLayout.coords.get(node.id);
                          if (!pos) return null;
                          const isCenterOrSelected =
                            node.id === activeFocalId || (!activeFocalId && idx === 0);
                          const r = isCenterOrSelected
                            ? 15
                            : Math.min(12, 6.5 + Math.sqrt(Math.max(1, node.degree)) * 1.8);

                          return (
                            <g
                              key={node.id}
                              onClick={() => void inspectEntity(node.id)}
                              className="cursor-pointer"
                            >
                              {isCenterOrSelected && (
                                <circle
                                  cx={pos.x}
                                  cy={pos.y}
                                  r={r + 12}
                                  fill="url(#equaxis-node-glow)"
                                />
                              )}
                              <circle
                                cx={pos.x}
                                cy={pos.y}
                                r={r}
                                fill={isCenterOrSelected ? "var(--accent-primary)" : "var(--bg-elevated)"}
                                stroke={isCenterOrSelected ? "var(--text-primary)" : "var(--text-muted)"}
                                strokeWidth={isCenterOrSelected ? 2 : 1.1}
                              />
                              <text
                                x={pos.x}
                                y={pos.y + r + 12}
                                textAnchor="middle"
                                fill={isCenterOrSelected ? "var(--text-primary)" : "var(--text-secondary)"}
                                fontSize={isCenterOrSelected ? "10" : "9"}
                                fontWeight={isCenterOrSelected ? "600" : "400"}
                                fontFamily="JetBrains Mono, monospace"
                              >
                                {node.label.slice(0, 18)}
                              </text>
                            </g>
                          );
                        })}
                      </svg>
                    </div>
                  )}
                </div>

                {/* 右侧实体三元组钻取面板 */}
                <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 lg:col-span-5">
                  <div className="mb-3 flex items-center justify-between">
                    <h3 className="text-[14.5px] font-semibold text-[var(--text-primary)]">
                      {isZh ? "实体上下游三元组钻取" : "Entity Triple Drilldown"}
                    </h3>
                    {selectedEntity && (
                      <span className="rounded-md bg-[var(--accent-soft)] px-2 py-0.5 font-mono text-[11px] font-semibold text-[var(--accent-primary)]">
                        {selectedEntity}
                      </span>
                    )}
                  </div>

                  {entityTrail.length > 1 && (
                    <div className="mb-3 flex flex-wrap items-center gap-1 text-[11px] text-[var(--text-muted)]">
                      {entityTrail.map((item, i) => (
                        <React.Fragment key={`${item}-${i}`}>
                          {i > 0 && <span>/</span>}
                          <button
                            type="button"
                            onClick={() => void inspectEntity(item, false)}
                            className={`font-mono hover:text-[var(--accent-primary)] ${
                              item === selectedEntity
                                ? "font-semibold text-[var(--accent-primary)]"
                                : ""
                            }`}
                          >
                            {item}
                          </button>
                        </React.Fragment>
                      ))}
                    </div>
                  )}

                  {!selectedEntity ? (
                    <div className="rounded-xl border border-dashed border-[var(--border-subtle)] px-4 py-12 text-center text-[12.5px] text-[var(--text-muted)]">
                      {isZh
                        ? "点击左侧暖炭知识图谱中的任意节点，即时调用 memoryEntity 钻取上下游三元组与邻接实体。"
                        : "Click any node in the knowledge graph to call memoryEntity and inspect incoming/outgoing triples."}
                    </div>
                  ) : loadingEntity ? (
                    <div className="py-10 text-center text-[12.5px] text-[var(--text-muted)]">
                      {isZh ? "正在钻取实体三元组..." : "Loading entity triples..."}
                    </div>
                  ) : entityDetail && entityDetail.ok ? (
                    <div className="space-y-4">
                      <div>
                        <div className="mb-1.5 text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                          {isZh
                            ? `出边关系 Outgoing (${entityDetail.outgoing.length})`
                            : `Outgoing (${entityDetail.outgoing.length})`}
                        </div>
                        {entityDetail.outgoing.length === 0 ? (
                          <div className="text-[11.5px] text-[var(--text-muted)]">
                            {isZh ? "无出边三元组" : "None"}
                          </div>
                        ) : (
                          <div className="max-h-36 space-y-1 overflow-y-auto font-mono text-[11.5px]">
                            {entityDetail.outgoing.map((t, i) => (
                              <div
                                key={`${t.predicate}-${t.object}-${i}`}
                                className="flex items-center gap-1.5 rounded-lg bg-[var(--bg-canvas)]/70 px-2.5 py-1.5"
                              >
                                <span className="shrink-0 text-[var(--accent-primary)]">
                                  {t.predicate}
                                </span>
                                <span className="text-[var(--text-muted)]">→</span>
                                <button
                                  type="button"
                                  onClick={() => void inspectEntity(t.object)}
                                  className="truncate text-left text-[var(--text-primary)] underline decoration-dotted hover:text-[var(--accent-primary)]"
                                >
                                  {t.object}
                                </button>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>

                      <div>
                        <div className="mb-1.5 text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                          {isZh
                            ? `入边关系 Incoming (${entityDetail.incoming.length})`
                            : `Incoming (${entityDetail.incoming.length})`}
                        </div>
                        {entityDetail.incoming.length === 0 ? (
                          <div className="text-[11.5px] text-[var(--text-muted)]">
                            {isZh ? "无入边三元组" : "None"}
                          </div>
                        ) : (
                          <div className="max-h-36 space-y-1 overflow-y-auto font-mono text-[11.5px]">
                            {entityDetail.incoming.map((t, i) => (
                              <div
                                key={`${t.subject}-${t.predicate}-${i}`}
                                className="flex items-center gap-1.5 rounded-lg bg-[var(--bg-canvas)]/70 px-2.5 py-1.5"
                              >
                                <button
                                  type="button"
                                  onClick={() => void inspectEntity(t.subject)}
                                  className="truncate text-left text-[var(--text-primary)] underline decoration-dotted hover:text-[var(--accent-primary)]"
                                >
                                  {t.subject}
                                </button>
                                <span className="text-[var(--text-muted)]">→</span>
                                <span className="shrink-0 text-[var(--accent-primary)]">
                                  {t.predicate}
                                </span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>

                      {entityDetail.neighbors.length > 0 && (
                        <div>
                          <div className="mb-1.5 text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                            {isZh ? "邻接实体 Neighbors" : "Neighbors"}
                          </div>
                          <div className="flex flex-wrap gap-1.5">
                            {entityDetail.neighbors.map((nb) => (
                              <button
                                key={nb.name}
                                type="button"
                                onClick={() => void inspectEntity(nb.name)}
                                className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1 font-mono text-[11px] text-[var(--text-primary)] transition-colors hover:border-[var(--accent-primary)] hover:text-[var(--accent-primary)]"
                              >
                                {nb.name} ({nb.degree})
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="rounded-xl border border-dashed border-[var(--border-subtle)] p-4 text-[12px] text-[var(--text-muted)]">
                      {entityDetail?.error ||
                        (isZh
                          ? "未查询到该实体的三元组明细。"
                          : "No triples found for this entity.")}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
export default CustomizeView;
