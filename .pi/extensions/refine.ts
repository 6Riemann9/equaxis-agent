import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function refine(pi: ExtensionAPI) {
  const loadStore = () => import("../../src/refine-store.mjs");
  const loadRsi = () => import("../../src/rsi-engine.mjs");

  pi.registerTool({
    name: "refine_propose",
    label: "Propose a change",
    defaultActive: false,
    description:
      "Draft a note, prompt rule, skill (.equaxis/skills/<slug>/SKILL.md), file, or safe config proposal for human review. Provide complete desired content, or dotPath and value for config. Never writes directly to targets.",
    parameters: Type.Object(
      {
        kind: Type.Union(["note", "file", "prompt", "config", "skill"].map((k) => Type.Literal(k))),
        reason: Type.String({ minLength: 1, maxLength: 1000 }),
        title: Type.Optional(Type.String({ maxLength: 140 })),
        target: Type.Optional(Type.String({ maxLength: 512 })),
        content: Type.Optional(Type.String({ maxLength: 131072 })),
        dotPath: Type.Optional(Type.String()),
        value: Type.Optional(Type.Union([Type.Boolean(), Type.Number(), Type.Array(Type.Number())])),
        source: Type.Optional(
          Type.Union(
            ["manual", "agent", "friction_miner", "trace_analysis", "skill_lifecycle", "memory_drift", "policy_audit"].map((s) =>
              Type.Literal(s)
            )
          )
        ),
        evidence: Type.Optional(
          Type.Object(
            {
              clusterId: Type.Optional(Type.String({ maxLength: 80 })),
              traceIds: Type.Optional(Type.Array(Type.String({ maxLength: 80 }), { maxItems: 12 })),
              summary: Type.Optional(Type.String({ maxLength: 600 }))
            },
            { additionalProperties: false }
          )
        )
      },
      { additionalProperties: false }
    ),
    async execute(_id, input, _signal, _update, ctx) {
      const row = (await loadStore()).createProposal({ ...input, projectRoot: ctx.cwd });
      const details = { id: row.id, status: row.status, kind: row.kind, target: row.target, title: row.title ?? "" };
      return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details };
    }
  });

  pi.registerTool({
    name: "rsi_scan",
    label: "RSI Friction & Evolution Scan",
    defaultActive: false,
    description:
      "Read-only human-in-the-loop RSI scan: mines telemetry friction clusters, approval/allowlist hotspots, suggest-only model routing advice, memory drift, pending skill candidates, and before/after outcome attribution for applied proposals.",
    parameters: Type.Object(
      {
        includeArchives: Type.Optional(Type.Boolean({ default: true })),
        maxRecommendations: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, default: 8 }))
      },
      { additionalProperties: false }
    ),
    async execute(_id, input, _signal, _update, ctx) {
      const rsi = await loadRsi();
      const report = rsi.runRsiScan({
        projectRoot: ctx.cwd,
        includeArchives: input.includeArchives ?? true,
        maxRecommendations: input.maxRecommendations ?? 8,
        persistOutcomes: false
      });
      const compact = {
        summary: report.summary,
        topClusters: report.frictionClusters.slice(0, 6).map((c) => ({
          clusterId: c.clusterId,
          category: c.category,
          severity: c.severity,
          count: c.count,
          summary: c.summary
        })),
        policyHotspots: report.policyHotspots.slice(0, 4),
        routingSuggestions: report.routingSuggestions.slice(0, 4),
        memoryDriftCount: report.memoryDrift.length,
        degradedProposals: report.appliedOutcomes.filter((o) => o.outcome.verdict === "degraded"),
        recommendations: report.recommendations.map((r) => ({
          id: r.id,
          title: r.title,
          severity: r.severity,
          kind: r.draft.kind,
          target: r.draft.target,
          summary: r.summary
        }))
      };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(compact, null, 2) }],
        details: compact
      };
    }
  });

  pi.registerCommand("equaxis-refine", {
    description:
      "Human-in-the-loop RSI workbench: list | scan | draft <index> | show <id> | verify <id> | evaluate | propose <kind> <target> <text> | approve/reject/rollback <id> [note]",
    async handler(args, ctx) {
      const [action = "list", arg, target, ...rest] = args.trim().split(/\s+/).filter(Boolean);
      const store = await loadStore();
      const projectRoot = ctx.cwd;
      try {
        if (action === "scan") {
          const rsi = await loadRsi();
          const report = rsi.runRsiScan({ projectRoot, includeArchives: true, persistOutcomes: true });
          const lines = [
            `RSI Scan (${report.summary.eventsScanned} events): ${report.summary.frictionClusters} friction clusters, ${report.summary.policyHotspots} policy hotspots, ${report.summary.driftedMemories} drifted memories, ${report.summary.pendingSkillCandidates} skill candidates, ${report.summary.degradedProposals} degraded proposals.`,
            ...report.recommendations.map((r, i) => `${i + 1}. [${r.severity}] (${r.draft.kind}) ${r.title} -> ${r.draft.target}`)
          ];
          return ctx.ui.notify(lines.join("\n"), "info");
        }
        if (action === "draft") {
          const idx = Number(arg) - 1;
          const rsi = await loadRsi();
          const report = rsi.runRsiScan({ projectRoot, includeArchives: true, persistOutcomes: false });
          if (!Number.isInteger(idx) || idx < 0 || idx >= report.recommendations.length) {
            throw new Error("Provide a valid 1-based recommendation index from /equaxis-refine scan");
          }
          const created = rsi.draftProposalFromRecommendation({ projectRoot, recommendation: report.recommendations[idx] });
          return ctx.ui.notify(`Drafted pending proposal ${created.id} (${created.kind} -> ${created.target})`, "info");
        }
        if (action === "evaluate") {
          const rsi = await loadRsi();
          const results = rsi.evaluateAppliedProposals({ projectRoot, includeArchives: true, persist: true });
          return ctx.ui.notify(
            results.length
              ? results.map((r) => `${r.proposalId.slice(0, 8)} [${r.outcome.verdict}] ${r.target}: ${r.outcome.summary}`).join("\n")
              : "No applied proposals to evaluate.",
            "info"
          );
        }
        if (action === "record" || action === "propose") {
          const content = rest.join(" ");
          const row = store.createProposal({
            projectRoot,
            kind: arg,
            target,
            content,
            source: "manual",
            ...(arg === "config" ? { dotPath: target, value: JSON.parse(content) } : {})
          });
          return ctx.ui.notify("Pending review " + row.id, "info");
        }
        const rows = store.listProposals({ projectRoot }) as Array<Record<string, any>>;
        if (action === "list") {
          return ctx.ui.notify(
            rows
              .filter((r: Record<string, any>) => !arg || r.kind === arg || r.status === arg)
              .map((r: Record<string, any>) =>
                [r.id.slice(0, 8), r.status, r.kind, r.target, r.outcome?.verdict ? `[${r.outcome.verdict}]` : ""]
                  .filter(Boolean)
                  .join(" ")
              )
              .join("\n") || "No proposals",
            "info"
          );
        }
        const matches = rows.filter((r: Record<string, any>) => arg && r.id.startsWith(arg));
        if (matches.length !== 1) throw new Error("Use a unique proposal ID");
        const row = matches[0];
        if (action === "verify") {
          const res = store.verifyProposal({ projectRoot, id: row.id });
          return ctx.ui.notify(
            `Verify ${row.id.slice(0, 8)} [${res.verification.status}]: ${res.verification.summary}`,
            res.verification.status === "passed" ? "info" : "warning"
          );
        }
        const detail = [row.title, row.target, row.reason, row.evidence?.summary, row.diff].filter(Boolean).join("\n");
        if (action === "show") return ctx.ui.notify(detail, "info");
        const change =
          action === "approve"
            ? store.approveAndApplyProposal
            : action === "reject"
              ? store.rejectProposal
              : action === "rollback"
                ? store.rollbackProposal
                : null;
        if (!change) throw new Error("Unknown proposal action");
        if (!ctx.hasUI || !(await ctx.ui.confirm(action + " " + row.id, detail))) return;
        const humanNotes = [target, ...rest].filter(Boolean).join(" ");
        const result = change({ projectRoot, id: row.id, approvedBy: "human", ...(humanNotes ? { humanNotes } : {}) });
        ctx.ui.notify(
          result.conflict ? "File changed. Review a new proposal." : result.status,
          result.conflict ? "warning" : "info"
        );
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
      }
    }
  });
}
