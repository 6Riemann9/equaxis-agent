import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createExtensionRuntimeServices } from "../../src/extension-runtime-services.mjs";

type DashboardTab = "overview" | "doctor" | "usage";

interface DoctorCheck {
  id?: string;
  name: string;
  ok?: boolean;
  status?: boolean;
  detail: string;
}

interface SubsystemStatus {
  id: string;
  label: string;
  state: "ready" | "warn" | "off";
  stateText: string;
  detail: string;
}

interface SessionUsageSnapshot {
  modelLabel: string;
  thinkingLevel: string;
  contextPercent: number | null;
  contextTokens: number | null;
  contextWindow: number;
  sessionCostUsd: number;
  sessionTokens: number;
  sessionInputTokens: number;
  sessionOutputTokens: number;
  sessionCacheReadTokens: number;
  assistantTurns: number;
}

interface DashboardSnapshot {
  ok: boolean;
  cwd: string;
  profile: string;
  telemetryFile: string;
  telemetry: ReturnType<ReturnType<typeof createExtensionRuntimeServices>["telemetry"]["stats"]>;
  metrics: ReturnType<ReturnType<typeof createExtensionRuntimeServices>["telemetry"]["metrics"]>;
  otlp: ReturnType<ReturnType<typeof createExtensionRuntimeServices>["telemetry"]["otlpStats"]>;
  doctor: {
    ok: boolean;
    runtimeRoot?: string;
    projectRoot?: string;
    cwd?: string;
    checks: DoctorCheck[];
  };
  subsystems: SubsystemStatus[];
  sessionUsage: SessionUsageSnapshot;
  costBrake: { enabled: boolean; maxSessionCostUsd: number };
  compaction: { enabled: boolean; strategy: string; thresholdPercent: number };
}

function parseArgs(raw: unknown) {
  const text = typeof raw === "string" ? raw : "";
  const args = text.trim().split(/\s+/).filter(Boolean);
  return {
    json: args.includes("--json"),
    fullscreen: args.includes("full") || args.includes("--full"),
    plain: args.includes("--plain") || args.includes("--text")
  };
}

function commandCwd(ctx: { cwd?: unknown }): string {
  return typeof ctx.cwd === "string" && ctx.cwd.length > 0 ? ctx.cwd : process.cwd();
}

function readSessionUsageSnapshot(ctx: ExtensionContext, thinkingLevel: string): SessionUsageSnapshot {
  const usage = ctx.getContextUsage?.();
  const modelLabel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "未选择模型";
  let sessionCostUsd = 0;
  let sessionTokens = 0;
  let sessionInputTokens = 0;
  let sessionOutputTokens = 0;
  let sessionCacheReadTokens = 0;
  let assistantTurns = 0;
  try {
    for (const entry of ctx.sessionManager?.getEntries?.() ?? []) {
      const msg = (entry as {
        message?: {
          role?: string;
          usage?: {
            cost?: { total?: number };
            totalTokens?: number;
            input?: number;
            inputTokens?: number;
            output?: number;
            outputTokens?: number;
            cacheRead?: number;
            cacheReadTokens?: number;
          };
        };
      })?.message;
      if (!msg?.usage) continue;
      if (msg.role === "assistant") assistantTurns += 1;
      sessionCostUsd += Number(msg.usage.cost?.total ?? 0);
      sessionTokens += Number(msg.usage.totalTokens ?? 0);
      sessionInputTokens += Number(msg.usage.inputTokens ?? msg.usage.input ?? 0);
      sessionOutputTokens += Number(msg.usage.outputTokens ?? msg.usage.output ?? 0);
      sessionCacheReadTokens += Number(msg.usage.cacheReadTokens ?? msg.usage.cacheRead ?? 0);
    }
  } catch {
    // catch-ok: 会话记录结构异常时安全降级为零统计，不影响仪表盘打开
  }
  return {
    modelLabel,
    thinkingLevel: thinkingLevel || "off",
    contextPercent: typeof usage?.percent === "number" ? usage.percent : null,
    contextTokens: typeof usage?.tokens === "number" ? usage.tokens : null,
    contextWindow: Number(usage?.contextWindow ?? 0),
    sessionCostUsd,
    sessionTokens,
    sessionInputTokens,
    sessionOutputTokens,
    sessionCacheReadTokens,
    assistantTurns
  };
}

function classifyDoctorCheck(item: DoctorCheck): "fail" | "warn" | "pass" {
  const ok = Boolean(item.ok ?? item.status);
  if (!ok) return "fail";
  const detail = String(item.detail ?? "");
  if (/\bwarn(?:ing)?\b|unavailable|none detected|missing|skipped|disabled/i.test(detail)) {
    return "warn";
  }
  return "pass";
}

function formatRuntimeDashboard(dashboard: DashboardSnapshot, formatDoctorReport: (doc: unknown) => string): string {
  const doctorText = formatDoctorReport(dashboard.doctor);
  const stats = dashboard.telemetry;
  const m = dashboard.metrics;
  const otlp = dashboard.otlp;
  const prefixText =
    m.prefixStability.samples > 0
      ? `${(m.prefixStability.avgRatio * 100).toFixed(1)}% (${m.prefixStability.samples} reqs)`
      : "n/a";
  return [
    `Equaxis Runtime Dashboard (profile=${dashboard.profile})`,
    `Telemetry: ${stats.buffered}/${stats.maxEvents} buffered · total=${stats.totalEmitted} · errors=${m.errorCount} · blocked=${m.blockedCount} · redactions=${m.redactions.total}`,
    `Telemetry file: ${dashboard.telemetryFile}`,
    `Tools: ${m.toolCalls} calls · success=${(m.toolSuccessRate * 100).toFixed(1)}% · avg=${m.avgToolLatencyMs}ms · p95=${m.p95ToolLatencyMs}ms`,
    `LLM & Cost: ${m.llmCalls} calls · tokens=${m.usage.totalTokens} (in=${m.usage.inputTokens} out=${m.usage.outputTokens} cacheRead=${m.usage.cacheReadTokens}) · cost=$${m.costUsd.toFixed(4)} · prefix=${prefixText}`,
    `OTel OTLP: ${otlp.active ? `${otlp.tracesUrl} (exported=${otlp.exported} queued=${otlp.queued} errors=${otlp.errors})` : "off"}`,
    "",
    doctorText
  ].join("\n");
}

export default function dashboardCommandExtension(pi: ExtensionAPI) {
  const services = createExtensionRuntimeServices({
    cwd: process.cwd(),
    extensionId: "dashboard-command",
    pi
  });

  function readSafeThinkingLevel(ctx: ExtensionContext): string {
    try {
      const level = pi.getThinkingLevel?.();
      if (typeof level === "string" && level) return level;
    } catch {
      // catch-ok: 单测直接调用命令未初始化 Pi 扩展运行时动作时回退 ctx.thinkingLevel
    }
    return String(ctx.thinkingLevel ?? "off");
  }

  async function buildDashboard(ctx: ExtensionContext): Promise<{ cwd: string; dashboard: DashboardSnapshot }> {
    const cwd = commandCwd(ctx);
    services.configure(cwd);
    const [
      { runDoctor },
      { resolveEffectiveExtensionSelection, resolveEffectiveProfile },
      { createFileMemoryPort },
      { detectCurrentSandbox },
      { loadSkillsFromDirectory }
    ] = await Promise.all([
      import("../../src/runtime-doctor.mjs"),
      import("../../src/runtime-profiles.mjs"),
      import("#memory"),
      import("#sandbox/probe"),
      import("../../src/skill-store.mjs")
    ]);

    const doctor = runDoctor({ projectRoot: cwd, cwd, env: process.env });
    const cfg = services.config as Record<string, any>;
    const profile = resolveEffectiveProfile(cfg?.runtime?.profile, process.env);
    const selection = resolveEffectiveExtensionSelection(profile, cfg?.extensions ?? {}, process.env);
    const activeExts = new Set<string>(selection ? selection.enabled : []);
    const disabledExts = new Set<string>(
      Array.isArray(selection?.disabled)
        ? selection.disabled
        : Array.isArray(cfg?.extensions?.disabled)
          ? cfg.extensions.disabled
          : []
    );
    const isExtActive = (id: string) =>
      profile === "full" ? !disabledExts.has(id) : activeExts.has(id) && !disabledExts.has(id);

    const checksById = new Map<string, DoctorCheck>((doctor.checks ?? []).map((c: DoctorCheck) => [c.id ?? c.name, c]));
    const metrics = services.telemetry.metrics({ includeDisk: true });
    const memoryStatus = createFileMemoryPort({
      cwd,
      storage: cfg?.memory?.storage ?? "project-global",
      rootDir: cfg?.memory?.rootDir ?? ".equaxis/memory"
    }).status();

    let skillsCount = 0;
    const rawSkillsDir = String(cfg?.skills?.rootDir ?? ".equaxis/skills");
    const primarySkillsDir = path.resolve(cwd, rawSkillsDir);
    const legacySkillsDir = path.resolve(cwd, ".pi/skills");
    const skillsDir = fs.existsSync(primarySkillsDir) ? primarySkillsDir : legacySkillsDir;
    if (cfg?.skills?.enabled !== false && fs.existsSync(skillsDir)) {
      try {
        skillsCount = loadSkillsFromDirectory(skillsDir).length;
      } catch {
        // catch-ok: 技能目录解析异常时降级计 0，不阻断 Dashboard 渲染
      }
    }

    const insideSandbox = Boolean(detectCurrentSandbox(process.env));
    const permMode = process.env.EQUAXIS_DESKTOP_PERMISSION_MODE?.trim() || "default";
    const adapterDetail = checksById.get("protocol-adapters")?.detail ?? "LSP/DAP 按需懒加载";
    const sbxCfg = cfg?.sandbox ?? {};
    const compCfg = cfg?.compaction ?? {};
    const relCfg = cfg?.reliability ?? {};
    const memCfg = cfg?.memory ?? {};

    const subsystems: SubsystemStatus[] = [
      {
        id: "codeintel",
        label: "CodeIntel",
        state: !isExtActive("code-intelligence") ? "off" : /unavailable/i.test(adapterDetail) ? "warn" : "ready",
        stateText: isExtActive("code-intelligence") ? "已就绪" : "未启用",
        detail: `${adapterDetail} · multi_edit / lsp_query`
      },
      {
        id: "hygiene",
        label: "Hygiene",
        state: isExtActive("context-hygiene") && compCfg.enabled !== false ? "ready" : "off",
        stateText: isExtActive("context-hygiene") ? "运行中" : "未启用",
        detail: `策略 ${compCfg.strategy ?? "snapcompact"} · 阈值 ${compCfg.thresholdPercent ?? 80}% · 大输出溢写保护`
      },
      {
        id: "memory",
        label: "Memory",
        state: memCfg.enabled === false || memCfg.backend === "unconfigured"
          ? "off"
          : (memoryStatus.brokenLinks ?? 0) > 0 || memoryStatus.indexTruncated
            ? "warn"
            : "ready",
        stateText: memCfg.enabled === false ? "已关闭" : `${memoryStatus.notesCount ?? 0} 笔记 / ${memoryStatus.wikiCount ?? 0} Wiki`,
        detail: `后端 ${memCfg.backend ?? "file"} · 自动召回 ${memCfg.autoRecall !== false ? "开" : "关"} · 待整理会话 ${memoryStatus.newSessionsSinceDream ?? 0}`
      },
      {
        id: "skills",
        label: "Skills",
        state: cfg?.skills?.enabled === false ? "off" : "ready",
        stateText: cfg?.skills?.enabled === false ? "已关闭" : `${skillsCount} 项`,
        detail: `按需注入 ${cfg?.skills?.autoInject !== false ? "开" : "关"} · 预算 ${cfg?.skills?.maxContextTokens ?? 3000} tok`
      },
      {
        id: "sandbox",
        label: "Sandbox",
        state: sbxCfg.enabled === false ? "warn" : "ready",
        stateText: sbxCfg.enabled === false ? "已禁用" : String(sbxCfg.defaultTier ?? "os-sandbox"),
        detail: `网络 ${sbxCfg.network?.policy ?? "allowlist"} · 运行环境 ${insideSandbox ? "隔离沙箱" : "宿主机"}`
      },
      {
        id: "governance",
        label: "Governance",
        state: relCfg.mode === "off" ? "warn" : "ready",
        stateText: `${String(relCfg.mode ?? "enforce")} (${permMode})`,
        detail: `拦截 ${metrics.blockedCount} · ${relCfg.costBrake?.enabled ? `熔断 $${Number(relCfg.costBrake?.maxSessionCostUsd ?? 2).toFixed(2)}` : "费用熔断已关闭"}`
      }
    ];

    const dashboard: DashboardSnapshot = {
      ok: Boolean(doctor.ok),
      cwd,
      profile,
      telemetryFile: services.paths.telemetryFile,
      telemetry: services.telemetry.stats(),
      metrics,
      otlp: services.telemetry.otlpStats(),
      doctor,
      subsystems,
      sessionUsage: readSessionUsageSnapshot(ctx, readSafeThinkingLevel(ctx)),
      costBrake: {
        enabled: Boolean(relCfg.costBrake?.enabled),
        maxSessionCostUsd: Number(relCfg.costBrake?.maxSessionCostUsd ?? 2)
      },
      compaction: {
        enabled: compCfg.enabled !== false,
        strategy: String(compCfg.strategy ?? "snapcompact"),
        thresholdPercent: Number(compCfg.thresholdPercent ?? 80)
      }
    };
    return { cwd, dashboard };
  }

  pi.registerCommand("dashboard", {
    description: "Show the Equaxis runtime dashboard (full = overlay view, --json = machine readable, --plain = text)",
    handler: async (rawArgs, ctx) => {
      const args = parseArgs(rawArgs);
      if (args.json) {
        const { dashboard } = await buildDashboard(ctx);
        ctx.ui.notify(JSON.stringify(dashboard, null, 2), "info");
        return;
      }

      if (args.fullscreen || (ctx.mode === "tui" && !args.plain)) {
        if (ctx.mode !== "tui") {
          ctx.ui.notify("Full-screen dashboard requires interactive TUI mode (use --plain or --json otherwise)", "error");
          return;
        }
        // 路由级懒加载 Pi TUI 控件与共享浮层视觉原语
        const [tuiMod, overlayMod, viewMod] = await Promise.all([
          import("@earendil-works/pi-tui"),
          import("../../src/tui/overlay-frame.mjs"),
          import("../../src/tui/equaxis-tui-view.mjs")
        ]);
        const built = await buildDashboard(ctx);
        await ctx.ui.custom<void>(
          (tui, theme, _keybindings, done) =>
            new DashboardViewer(
              built.dashboard,
              theme,
              done,
              () => tui.requestRender(),
              async () => (await buildDashboard(ctx)).dashboard,
              {
                matchesKey: tuiMod.matchesKey,
                overlay: overlayMod,
                view: viewMod
              }
            ),
          {
            overlay: true,
            overlayOptions: { anchor: "center", width: "88%", minWidth: 64, maxHeight: "86%" }
          }
        );
        return;
      }

      const { formatDoctorReport } = await import("../../src/runtime-doctor.mjs");
      const { dashboard } = await buildDashboard(ctx);
      ctx.ui.notify(formatRuntimeDashboard(dashboard, formatDoctorReport), "info");
    }
  });
}

interface ViewerDeps {
  matchesKey: typeof import("@earendil-works/pi-tui").matchesKey;
  overlay: typeof import("../../src/tui/overlay-frame.mjs");
  view: typeof import("../../src/tui/equaxis-tui-view.mjs");
}

const DASHBOARD_TABS: Array<{ id: DashboardTab; label: string }> = [
  { id: "overview", label: "运行时概览" },
  { id: "doctor", label: "Doctor 体检" },
  { id: "usage", label: "会话费用与上下文" }
];

class DashboardViewer {
  private activeTab: DashboardTab = "overview";
  private onlyProblems = false;
  private offset = 0;
  private revision = 0;
  private cachedWidth = -1;
  private cachedHeight = -1;
  private cachedOffset = -1;
  private cachedTab: DashboardTab | "" = "";
  private cachedOnlyProblems = false;
  private cachedRevision = -1;
  private cachedLines: string[] = [];
  private tabRowY = -1;
  private filterRowY = -1;
  private tabHits: Array<{ id: DashboardTab; startX: number; endX: number }> = [];
  private maxOffset = 0;

  constructor(
    private dashboard: DashboardSnapshot,
    private readonly theme: ExtensionContext["ui"]["theme"],
    private readonly done: () => void,
    private readonly requestRender: () => void,
    private readonly refreshDashboard: () => Promise<DashboardSnapshot>,
    private readonly deps: ViewerDeps
  ) {}

  handleInput(data: string): void {
    const { matchesKey } = this.deps;
    if (matchesKey(data, "escape") || data === "q" || data === "Q") {
      this.done();
      return;
    }
    const order: DashboardTab[] = ["overview", "doctor", "usage"];
    if (matchesKey(data, "tab") || matchesKey(data, "right") || data === "l") {
      this.activeTab = order[(order.indexOf(this.activeTab) + 1) % order.length];
      this.offset = 0;
    } else if (matchesKey(data, "shift+tab") || matchesKey(data, "left") || data === "h") {
      this.activeTab = order[(order.indexOf(this.activeTab) + order.length - 1) % order.length];
      this.offset = 0;
    } else if (data === "1" || data === "2" || data === "3") {
      this.activeTab = order[Number(data) - 1];
      this.offset = 0;
    } else if ((data === "f" || data === "F") && this.activeTab === "doctor") {
      this.onlyProblems = !this.onlyProblems;
      this.offset = 0;
    } else if (data === "r" || data === "R") {
      void this.refreshDashboard().then((next) => {
        this.dashboard = next;
        this.revision += 1;
        this.invalidate();
        this.requestRender();
      }).catch(() => {
        // catch-ok: 刷新失败保持旧快照不崩溃
      });
      return;
    } else if (matchesKey(data, "up") || data === "k") {
      this.offset = Math.max(0, this.offset - 1);
    } else if (matchesKey(data, "down") || data === "j") {
      this.offset = Math.min(this.maxOffset, this.offset + 1);
    } else if (matchesKey(data, "pageUp")) {
      this.offset = Math.max(0, this.offset - 10);
    } else if (matchesKey(data, "pageDown")) {
      this.offset = Math.min(this.maxOffset, this.offset + 10);
    } else if (matchesKey(data, "home")) {
      this.offset = 0;
    } else if (matchesKey(data, "end")) {
      this.offset = this.maxOffset;
    } else {
      return;
    }
    this.requestRender();
  }

  handleMouse(event: { type?: string; button?: string; x?: number; y?: number; wheelDelta?: number }): {
    handled?: boolean;
    render?: boolean;
  } | undefined {
    if (!event) return undefined;
    if (event.type === "wheel") {
      const delta = Number(event.wheelDelta ?? 0);
      if (delta < 0) this.offset = Math.max(0, this.offset - 3);
      else if (delta > 0) this.offset = Math.min(this.maxOffset, this.offset + 3);
      this.requestRender();
      return { handled: true, render: true };
    }
    if ((event.type === "press" || event.type === "click") && event.button === "left") {
      if (event.y === this.tabRowY) {
        const x = Number(event.x ?? -1);
        const hit = this.tabHits.find((t) => x >= t.startX && x <= t.endX);
        if (hit) {
          this.activeTab = hit.id;
          this.offset = 0;
          this.requestRender();
          return { handled: true, render: true };
        }
      }
      if (this.activeTab === "doctor" && event.y === this.filterRowY) {
        this.onlyProblems = !this.onlyProblems;
        this.offset = 0;
        this.requestRender();
        return { handled: true, render: true };
      }
      return { handled: true };
    }
    return undefined;
  }

  private buildBodyLines(innerWidth: number): { lines: string[]; filterRelY: number } {
    const { overlay, view } = this.deps;
    const t = view.defaultThemeAdapter(this.theme);
    const d = this.dashboard;
    const m = d.metrics;
    const checks = d.doctor.checks ?? [];
    const problemCount = checks.filter((c) => classifyDoctorCheck(c) !== "pass").length;

    if (this.activeTab === "overview") {
      const lines: string[] = [];
      const summary = [
        overlay.renderMetricBadge("档位", d.profile, "accent", t),
        overlay.renderMetricBadge("体检", d.ok ? "健康" : `${problemCount} 异常`, d.ok ? "success" : "warning", t),
        overlay.renderMetricBadge("遥测", `${d.telemetry.buffered}/${d.telemetry.maxEvents}`, "mdLink", t),
        overlay.renderMetricBadge("OTLP", d.otlp.active ? "已开启" : "未开启", d.otlp.active ? "success" : "dim", t)
      ].join(t.fg("dim", " · "));
      lines.push(overlay.fitOverlayWidth(summary, innerWidth));
      lines.push(overlay.fitOverlayWidth(t.fg("borderMuted", "─".repeat(innerWidth)), innerWidth));
      lines.push(overlay.fitOverlayWidth(`${t.fg("accent", "◈")} ${t.bold("核心扩展与子系统实时就绪状态")}`, innerWidth));

      for (const sub of d.subsystems ?? []) {
        const tone = sub.state === "ready" ? "success" : sub.state === "warn" ? "warning" : "dim";
        const icon = sub.state === "ready" ? "●" : sub.state === "warn" ? "!" : "○";
        const head = `${t.fg(tone, icon)} ${t.bold(sub.label.padEnd(11))} ${t.fg(tone, `[${sub.stateText}]`)}`;
        lines.push(overlay.fitOverlayWidth(view.truncateAnsiWidth(`${head}  ${t.fg("muted", sub.detail)}`, innerWidth), innerWidth));
      }

      lines.push(overlay.fitOverlayWidth(t.fg("borderMuted", "─".repeat(innerWidth)), innerWidth));
      const toolSummary = `工具调用: ${m.toolCalls} 次 · 成功率 ${(m.toolSuccessRate * 100).toFixed(1)}% · 平均 ${m.avgToolLatencyMs}ms / P95 ${m.p95ToolLatencyMs}ms`;
      lines.push(overlay.fitOverlayWidth(t.fg("muted", toolSummary), innerWidth));
      lines.push(overlay.fitOverlayWidth(t.fg("dim", `遥测文件: ${d.telemetryFile}`), innerWidth));
      return { lines, filterRelY: -1 };
    }

    if (this.activeTab === "doctor") {
      const lines: string[] = [];
      const passCount = checks.filter((c) => classifyDoctorCheck(c) === "pass").length;
      const filterRow = `${t.fg("muted", "[F] 仅看警告/失败异常:")} ${overlay.renderTogglePill(this.onlyProblems, t)}  ${t.fg("dim", `(通过 ${passCount} · 异常/告警 ${checks.length - passCount})`)}`;
      const filterRelY = lines.length;
      lines.push(overlay.fitOverlayWidth(filterRow, innerWidth));
      lines.push(overlay.fitOverlayWidth(t.fg("borderMuted", "─".repeat(innerWidth)), innerWidth));

      const filtered = this.onlyProblems ? checks.filter((c) => classifyDoctorCheck(c) !== "pass") : checks;
      if (filtered.length === 0) {
        lines.push(...overlay.renderEmptyState("全部 Doctor 检查项均健康通过，无警告或失败项", "按 F 切回查看全部检查明细", innerWidth, t));
        return { lines, filterRelY };
      }

      filtered.forEach((chk, idx) => {
        const cls = classifyDoctorCheck(chk);
        const tone = cls === "fail" ? "error" : cls === "warn" ? "warning" : "success";
        const tag = cls === "fail" ? "[✗ 失败]" : cls === "warn" ? "[! 告警]" : "[✓ 通过]";
        const prefix = `${t.fg("dim", `#${String(idx + 1).padStart(2, "0")}`)} ${t.fg(tone, tag)} ${t.bold(chk.name)}`;
        lines.push(overlay.fitOverlayWidth(view.truncateAnsiWidth(`${prefix} — ${t.fg("muted", chk.detail)}`, innerWidth), innerWidth));
      });
      return { lines, filterRelY };
    }

    // Tab 3: 会话费用与上下文
    const s = d.sessionUsage;
    const lines: string[] = [];
    const bar = view.renderContextProgressBar({ percent: s.contextPercent, width: 16, theme: t });
    const ctxTokensText = s.contextWindow > 0 ? `${s.contextTokens ?? 0} / ${s.contextWindow}` : "未知窗口";
    lines.push(overlay.fitOverlayWidth(`${t.fg("accent", "◈")} ${t.bold("模型与上下文窗口")}`, innerWidth));
    lines.push(overlay.fitOverlayWidth(`  模型: ${t.fg("text", s.modelLabel)}  ${t.fg("dim", `思考深度=${s.thinkingLevel}`)}`, innerWidth));
    lines.push(overlay.fitOverlayWidth(`  占用: ${bar}  ${t.fg("muted", ctxTokensText)}  ${t.fg("dim", `(压缩 ${d.compaction.strategy} @ ${d.compaction.thresholdPercent}%)`)}`, innerWidth));
    lines.push(overlay.fitOverlayWidth(t.fg("borderMuted", "─".repeat(innerWidth)), innerWidth));

    lines.push(overlay.fitOverlayWidth(`${t.fg("accent", "◈")} ${t.bold("当前会话与遥测费用统计")}`, innerWidth));
    lines.push(overlay.fitOverlayWidth(`  会话累计: ${s.assistantTurns} 轮 · ${s.sessionTokens} tok (in=${s.sessionInputTokens} out=${s.sessionOutputTokens} cacheRead=${s.sessionCacheReadTokens}) · $${s.sessionCostUsd.toFixed(4)}`, innerWidth));
    const brakeRatio = d.costBrake.enabled && d.costBrake.maxSessionCostUsd > 0 ? Math.min(100, Math.round((m.costUsd / d.costBrake.maxSessionCostUsd) * 100)) : 0;
    const brakeSummary = d.costBrake.enabled
      ? `$${m.costUsd.toFixed(4)} / $${d.costBrake.maxSessionCostUsd.toFixed(2)} (${brakeRatio}%)`
      : `$${m.costUsd.toFixed(4)} (费用上限已关闭)`;
    lines.push(overlay.fitOverlayWidth(`  遥测汇总: ${m.llmCalls} 次 LLM · ${m.usage.totalTokens} tok · ${brakeSummary}`, innerWidth));
    const prefixText = m.prefixStability.samples > 0
      ? `${(m.prefixStability.avgRatio * 100).toFixed(1)}% (最低 ${(m.prefixStability.minRatio * 100).toFixed(1)}% · ${m.prefixStability.samples} 次采样)`
      : "暂无采样";
    lines.push(overlay.fitOverlayWidth(`  KV 前缀稳定度: ${t.fg("mdLink", prefixText)}`, innerWidth));
    lines.push(overlay.fitOverlayWidth(`  安全与脱敏: 错误 ${m.errorCount} · 阻断 ${m.blockedCount} · 密钥脱敏 ${m.redactions.total}`, innerWidth));
    lines.push(overlay.fitOverlayWidth(`  OTel OTLP: ${d.otlp.active ? `${d.otlp.tracesUrl} (已导出 ${d.otlp.exported} · 队列 ${d.otlp.queued})` : "未启用"}`, innerWidth));
    return { lines, filterRelY: -1 };
  }

  render(width: number): string[] {
    const safeWidth = Math.max(48, Math.floor(width));
    const innerWidth = safeWidth - 4;
    const { overlay, view } = this.deps;
    const t = view.defaultThemeAdapter(this.theme);

    const { lines: bodyContent, filterRelY } = this.buildBodyLines(innerWidth);
    const visibleRows = Math.min(20, Math.max(8, bodyContent.length));
    const height = visibleRows + 7;
    this.maxOffset = Math.max(0, bodyContent.length - visibleRows);
    this.offset = Math.max(0, Math.min(this.offset, this.maxOffset));

    if (
      this.cachedWidth === safeWidth &&
      this.cachedHeight === height &&
      this.cachedOffset === this.offset &&
      this.cachedTab === this.activeTab &&
      this.cachedOnlyProblems === this.onlyProblems &&
      this.cachedRevision === this.revision &&
      this.cachedLines.length > 0
    ) {
      return this.cachedLines;
    }

    const checks = this.dashboard.doctor.checks ?? [];
    const failOrWarn = checks.filter((c) => classifyDoctorCheck(c) !== "pass").length;
    const tabs: Array<{ id: DashboardTab; label: string; count?: number }> = DASHBOARD_TABS.map((tab) =>
      tab.id === "doctor" ? { ...tab, count: failOrWarn > 0 ? failOrWarn : checks.length } : tab
    );

    this.tabHits = [];
    let cursorX = 2;
    tabs.forEach((tab, idx) => {
      const suffix = typeof tab.count === "number" ? `(${tab.count})` : "";
      const w = view.visibleTuiWidth(`▸ ${tab.label}${suffix}`);
      this.tabHits.push({ id: tab.id, startX: cursorX, endX: cursorX + w });
      cursorX += w + (idx < tabs.length - 1 ? 3 : 0);
    });

    const page = bodyContent.slice(this.offset, this.offset + visibleRows);
    this.tabRowY = 1;
    const contentStartY = 3; // top=0, tabStrip=1, divider=2, pageStart=3
    this.filterRowY = filterRelY >= 0 && filterRelY >= this.offset && filterRelY < this.offset + page.length
      ? contentStartY + (filterRelY - this.offset)
      : -1;

    const frameBody = [
      overlay.renderTabStrip({ tabs, activeId: this.activeTab, width: innerWidth, theme: t }),
      overlay.fitOverlayWidth(t.fg("borderMuted", "─".repeat(innerWidth)), innerWidth),
      ...page
    ];
    const rowPager = bodyContent.length > visibleRows ? ` · 第 ${this.offset + 1}-${this.offset + page.length}/${bodyContent.length} 行` : "";
    const footerHint = this.activeTab === "doctor"
      ? `Tab/←→ 切页 · F 仅看异常 · ↑↓/滚轮翻页 · R 刷新 · Q/Esc 关闭${rowPager}`
      : `Tab/←→ 切页 · 1/2/3 直达 · ↑↓/滚轮翻页 · R 刷新 · Q/Esc 关闭${rowPager}`;

    const rendered = overlay.renderOverlayBox({
      width: safeWidth,
      title: "Equaxis 运行时观测与体检面板",
      subtitle: `档位 ${this.dashboard.profile}`,
      badge: this.dashboard.ok ? t.fg("success", "READY") : t.fg("warning", "ATTENTION"),
      bodyLines: frameBody,
      footerHint,
      theme: t
    });

    this.cachedWidth = safeWidth;
    this.cachedHeight = height;
    this.cachedOffset = this.offset;
    this.cachedTab = this.activeTab;
    this.cachedOnlyProblems = this.onlyProblems;
    this.cachedRevision = this.revision;
    this.cachedLines = rendered;
    return this.cachedLines;
  }

  invalidate(): void {
    this.cachedWidth = -1;
  }
}
