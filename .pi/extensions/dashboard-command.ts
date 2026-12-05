import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import { createExtensionRuntimeServices } from "../../src/extension-runtime-services.mjs";
import { formatDoctorReport, runDoctor } from "../../src/runtime-doctor.mjs";
import { makeUiKit } from "../../src/ui-kit.mjs";

type DashboardArgs = {
  json: boolean;
  fullscreen: boolean;
  plain: boolean;
};

interface DoctorCheck {
  name: string;
  ok?: boolean;
  status?: boolean;
  detail: string;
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
}

function parseArgs(raw: unknown): DashboardArgs {
  const text = typeof raw === "string" ? raw : "";
  const args = text.trim().split(/\s+/).filter(Boolean);
  return {
    json: args.includes("--json"),
    fullscreen: args.includes("full") || args.includes("--full"),
    plain: args.includes("--plain") || args.includes("--text"),
  };
}

function commandCwd(ctx: { cwd?: unknown }): string {
  return typeof ctx.cwd === "string" && ctx.cwd.length > 0 ? ctx.cwd : process.cwd();
}

function formatRuntimeDashboard(dashboard: DashboardSnapshot): string {
  const doctorText = formatDoctorReport(dashboard.doctor);
  const stats = dashboard.telemetry;
  const m = dashboard.metrics;
  const otlp = dashboard.otlp;
  const prefixText = m.prefixStability.samples > 0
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
    doctorText,
  ].join("\n");
}

function renderRuntimeDashboardLines(dashboard: DashboardSnapshot, kit: ReturnType<typeof makeUiKit>): string[] {
  const m = dashboard.metrics;
  const otlp = dashboard.otlp;
  const prefixText = m.prefixStability.samples > 0
    ? `${(m.prefixStability.avgRatio * 100).toFixed(1)}%`
    : "n/a";
  const lines: string[] = [
    kit.paint("accent", `Runtime Profile: ${dashboard.profile}`),
    kit.paint(
      "dim",
      `Telemetry: ${dashboard.telemetry.buffered}/${dashboard.telemetry.maxEvents} buffered (total=${dashboard.telemetry.totalEmitted}, errors=${m.errorCount}, blocked=${m.blockedCount}, redactions=${m.redactions.total})`,
    ),
    kit.paint("dim", `Trace File: ${dashboard.telemetryFile}`),
    kit.paint(
      "dim",
      `Tools: ${m.toolCalls} · success ${(m.toolSuccessRate * 100).toFixed(1)}% · avg ${m.avgToolLatencyMs}ms · p95 ${m.p95ToolLatencyMs}ms`,
    ),
    kit.paint(
      "dim",
      `LLM/Cost: ${m.llmCalls} calls · ${m.usage.totalTokens} tok (cacheRead=${m.usage.cacheReadTokens}) · $${m.costUsd.toFixed(4)} · prefix=${prefixText}`,
    ),
    kit.paint(
      otlp.active ? "success" : "dim",
      `OTel OTLP: ${otlp.active ? `active (${otlp.tracesUrl}, exported=${otlp.exported}, errors=${otlp.errors})` : "off"}`,
    ),
    "",
  ];
  for (const item of dashboard.doctor.checks ?? []) {
    const ok = Boolean(item.ok ?? item.status);
    const badge = ok ? kit.paint("success", "PASS") : kit.paint("error", "FAIL");
    lines.push(`${badge}  ${item.name}: ${item.detail}`);
  }
  lines.push("", dashboard.ok ? kit.paint("success", "READY") : kit.paint("error", "NOT READY"));
  return lines;
}

export default function dashboardCommandExtension(pi: ExtensionAPI) {
  const services = createExtensionRuntimeServices({
    cwd: process.cwd(),
    extensionId: "dashboard-command",
    pi,
  });

  function buildDashboard(ctx: { cwd?: unknown }): { cwd: string; dashboard: DashboardSnapshot } {
    const cwd = commandCwd(ctx);
    services.configure(cwd);
    const doctor = runDoctor({ projectRoot: cwd, cwd, env: process.env });
    const profile = String(services.config?.runtime?.profile ?? "standard");
    return {
      cwd,
      dashboard: {
        ok: Boolean(doctor.ok),
        cwd,
        profile,
        telemetryFile: services.paths.telemetryFile,
        telemetry: services.telemetry.stats(),
        metrics: services.telemetry.metrics({ includeDisk: true }),
        otlp: services.telemetry.otlpStats(),
        doctor,
      },
    };
  }

  pi.registerCommand("dashboard", {
    description: "Show the Equaxis runtime dashboard (full = full-screen view, --json = machine readable)",
    handler: async (rawArgs, ctx) => {
      const args = parseArgs(rawArgs);
      if (args.json) {
        const { dashboard } = buildDashboard(ctx);
        ctx.ui.notify(JSON.stringify(dashboard, null, 2), "info");
        return;
      }

      if (args.fullscreen || (ctx.mode === "tui" && !args.plain)) {
        if (ctx.mode !== "tui") {
          ctx.ui.notify("Full-screen dashboard requires interactive TUI mode (use --plain or --json otherwise)", "error");
          return;
        }
        const { dashboard } = buildDashboard(ctx);
        await ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
          return new DashboardViewer(dashboard, theme, done, () => tui.requestRender());
        });
        return;
      }

      const { dashboard } = buildDashboard(ctx);
      ctx.ui.notify(formatRuntimeDashboard(dashboard), "info");
    },
  });
}

class DashboardViewer {
  private offset = 0;
  private cachedWidth = -1;
  private cachedHeight = -1;
  private cachedOffset = -1;
  private cachedLines: string[] = [];

  constructor(
    private readonly dashboard: DashboardSnapshot,
    private readonly theme: ExtensionContext["ui"]["theme"],
    private readonly done: () => void,
    private readonly requestRender: () => void,
  ) {}

  handleInput(data: string): void {
    const total = this.cachedLines.length;
    if (matchesKey(data, "escape") || data === "q" || data === "Q") {
      this.done();
      return;
    }
    if (matchesKey(data, "up") || data === "k") this.offset = Math.max(0, this.offset - 1);
    else if (matchesKey(data, "down") || data === "j") this.offset = Math.min(Math.max(0, total - 1), this.offset + 1);
    else if (matchesKey(data, "pageUp")) this.offset = Math.max(0, this.offset - 12);
    else if (matchesKey(data, "pageDown")) this.offset = Math.min(Math.max(0, total - 1), this.offset + 12);
    else if (matchesKey(data, "home")) this.offset = 0;
    else if (matchesKey(data, "end")) this.offset = Math.max(0, total - 1);
    this.requestRender();
  }

  render(width: number): string[] {
    const kit = makeUiKit({ theme: this.theme });
    const lines = renderRuntimeDashboardLines(this.dashboard, kit);
    const height = Math.min(32, Math.max(10, lines.length + 6));

    if (
      this.cachedWidth === width &&
      this.cachedHeight === height &&
      this.cachedOffset === this.offset &&
      this.cachedLines.length === lines.length
    ) {
      return this.cachedLines;
    }

    const visibleRows = Math.max(1, height - 5);
    this.offset = Math.min(this.offset, Math.max(0, lines.length - visibleRows));
    const page = lines.slice(this.offset, this.offset + visibleRows);

    const top =
      kit.paint("accent", kit.bold("Equaxis Runtime Dashboard")) +
      kit.paint("dim", "  Up/Down PgUp/PgDn Home/End scroll · Q/Esc close");
    const bottom = kit.paint(
      "dim",
      `rows ${lines.length === 0 ? 0 : this.offset + 1}-${this.offset + page.length} of ${lines.length}`,
    );

    const out = [top, kit.paint("borderMuted", "─".repeat(Math.max(1, width))), ...page, kit.paint("borderMuted", "─".repeat(Math.max(1, width))), bottom];
    this.cachedWidth = width;
    this.cachedHeight = height;
    this.cachedOffset = this.offset;
    this.cachedLines = out.map((line) => truncateToWidth(line, Math.max(1, width)));
    return this.cachedLines;
  }

  invalidate(): void {
    this.cachedWidth = -1;
  }
}
