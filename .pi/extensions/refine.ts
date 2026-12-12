import crypto from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createExtensionRuntimeServices } from "../../src/extension-runtime-services.mjs";

interface RefineConfig {
  enabled: boolean;
  rootDir: string;
}

interface RefineEntry {
  id: string;
  kind: "note" | "prompt" | "file";
  action: "create";
  target: string;
  content: string;
  at: string;
  rolledBack?: boolean;
}

/**
 * 精简版 Refine 账本扩展（基于会话内存账本，等待新版可观测性落盘引擎就位）。
 */
export default function equaxisRefine(pi: ExtensionAPI): void {
  const services = createExtensionRuntimeServices({ cwd: process.cwd(), extensionId: "refine", pi });
  let config = services.config.refine as RefineConfig;
  const entries: RefineEntry[] = [];

  function trace(ctx: ExtensionContext, event: string, data: Record<string, unknown> = {}): void {
    services.trace.record(ctx, event, data);
  }

  pi.registerCommand("equaxis-refine", {
    description:
      "Refinement ledger: list [kind] | record <kind> <target> <text> | rollback <id>. Kinds: note, prompt, file.",
    handler: async (args, ctx) => {
      if (!config.enabled) {
        ctx.ui.notify("Refine ledger is disabled (.equaxis/equaxis.json refine.enabled)", "info");
        return;
      }
      const [subcommand, ...rest] = args.trim().split(/\s+/);
      try {
        switch (subcommand ?? "list") {
          case "list": {
            const kind = rest[0] && ["note", "prompt", "file"].includes(rest[0]) ? rest[0] : undefined;
            const records = entries
              .filter((r) => !r.rolledBack && (!kind || r.kind === kind))
              .slice(-20);
            ctx.ui.notify(
              records.length
                ? `Refine ledger (${kind ?? "all"}):\n` + records.map((record) => `- ${record.id.slice(0, 14)} ${record.action} ${record.kind} ${record.target} @ ${record.at}`).join("\n")
                : "Refine ledger: empty",
              "info"
            );
            return;
          }
          case "record": {
            const [kind, target, ...text] = rest;
            if (!kind || !target || !text.length) throw new Error("record requires <kind> <target> <text>");
            if (!["note", "prompt", "file"].includes(kind)) throw new Error("kind must be note, prompt, or file");
            const record: RefineEntry = {
              id: `ref_${crypto.randomBytes(6).toString("hex")}`,
              kind: kind as "note" | "prompt" | "file",
              action: "create",
              target,
              content: text.join(" "),
              at: new Date().toISOString()
            };
            entries.push(record);
            trace(ctx, "refine_recorded", { id: record.id, kind, target: record.target, action: record.action });
            ctx.ui.notify(`Refinement recorded: ${record.id} (${kind} ${record.target})`, "info");
            return;
          }
          case "rollback": {
            const id = rest[0] ?? "";
            if (!id) throw new Error("rollback requires <id>");
            const record = entries.find((item) => item.id === id || item.id.startsWith(id));
            if (!record) throw new Error(`refine record not found: ${id}`);
            record.rolledBack = true;
            trace(ctx, "refine_rolled_back", { id: record.id, target: record.target, kind: record.kind });
            ctx.ui.notify(`Rolled back ${record.id} (${record.kind} ${record.target})`, "info");
            return;
          }
          default:
            throw new Error(`unknown subcommand: ${subcommand}`);
        }
      } catch (error) {
        ctx.ui.notify(`equaxis-refine: ${error instanceof Error ? error.message : String(error)}`, "error");
      }
    }
  });

  pi.on("session_start", async (_event, ctx) => {
    services.configure(ctx.cwd);
    config = services.config.refine as RefineConfig;
    if (!config.enabled) return;
    trace(ctx, "refine_status", { enabled: true, latest: entries[entries.length - 1]?.id ?? null, count: entries.length });
  });
}
