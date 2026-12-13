import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createLazyService } from "../../src/lazy-lifecycle.mjs";
import { loadEquaxisConfig } from "../../src/equaxis-config.mjs";

export default function checkpointTools(pi: ExtensionAPI) {
  const service = createLazyService({ name: "session-checkpoint", owner: pi, load: () => import("../../src/session-checkpoint.mjs") });
  const common = { checkpointId: Type.Optional(Type.String({ minLength: 1 })) };
  for (const undo of [false, true]) {
    pi.registerTool({
      name: undo ? "checkpoint_undo" : "checkpoint_diff",
      label: undo ? "Undo session file(s)" : "Session diff",
      defaultActive: false,
      ...(!undo ? { annotations: { readOnlyHint: true } } : {}),
      description: undo
        ? "Undo one or multiple files (or an entire checkpointId) changed in this session atomically. First dryRun, then pass previewHash to apply."
        : "Review this session's file edits, line stats, and redacted unified diff (supports summaryOnly=true for compact overview).",
      parameters: undo
        ? Type.Object({
            ...common,
            path: Type.Optional(Type.String({ minLength: 1 })),
            paths: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
            target: Type.Optional(Type.Union([Type.Literal("last"), Type.Literal("session_baseline")])),
            dryRun: Type.Optional(Type.Boolean()),
            previewHash: Type.Optional(Type.String({ minLength: 64 }))
          })
        : Type.Object({
            ...common,
            path: Type.Optional(Type.String()),
            scope: Type.Optional(Type.Union([Type.Literal("session"), Type.Literal("last")])),
            summaryOnly: Type.Optional(Type.Boolean()),
            maxDiffBytes: Type.Optional(Type.Integer({ minimum: 1, maximum: 65536 }))
          }),
      async execute(toolCallId, params, _signal, _update, ctx) {
        const init = await service.tryEnsure();
        if (!init.ok) throw new Error(init.reason);
        const config = loadEquaxisConfig(ctx.cwd).reliability;
        const input = {
          ...params,
          projectRoot: ctx.cwd,
          sessionId: ctx.sessionManager.getSessionId(),
          toolCallId,
          traceDir: config.traceDir,
          protectPaths: config.protectPaths
        };
        const details = undo
          ? init.value.undoSessionFile({ ...input, dryRun: !("previewHash" in params) || Boolean(params.dryRun) })
          : init.value.diffSessionCheckpoint(input);
        return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details, isError: !details.ok };
      }
    });
  }
}
