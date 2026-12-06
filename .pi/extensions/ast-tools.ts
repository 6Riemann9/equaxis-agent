import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createExtensionRuntimeServices } from "../../src/extension-runtime-services.mjs";
import { createLazyService } from "../../src/lazy-lifecycle.mjs";

const PositionFields = {
  path: Type.String({ minLength: 1, description: "Workspace-relative JavaScript or TypeScript file" }),
  line: Type.Integer({ minimum: 0, description: "Zero-based line" }),
  character: Type.Integer({ minimum: 0, description: "Zero-based character" })
};

const ScopeField = Type.Optional(Type.Union([
  Type.Literal("file"),
  Type.Literal("workspace")
], { description: "Rename search scope; workspace allows cross-file references and requires expectedHashes when applying" }));

export default function astToolsExtension(pi: ExtensionAPI): void {
  const services = createExtensionRuntimeServices({ cwd: process.cwd(), extensionId: "ast-tools", pi });
  let context: ExtensionContext | undefined;

  // 延迟到首次调用 ast_inspect / ast_rename 时再导入 typescript 编译器重依赖
  const astService = createLazyService({
    name: "ast-tools",
    owner: pi,
    load: async () => await import("../../src/ast-tools.mjs")
  });

  function resolveCwd(ctx?: Pick<ExtensionContext, "cwd">): string {
    const nextCwd = ctx?.cwd ?? context?.cwd;
    if (nextCwd && path.resolve(nextCwd) !== services.cwd) {
      services.configure(nextCwd);
    }
    return nextCwd ?? services.cwd;
  }

  const trace = (event: string, data: Record<string, unknown>) => {
    if (context) services.trace.record(context, event, data);
  };

  pi.registerTool({
    name: "ast_inspect",
    label: "AST Inspect",
    defaultActive: false,
    description: "Inspect a TypeScript or JavaScript symbol, definition, and rename capability at a source position.",
    promptSnippet: "Inspect a JavaScript or TypeScript symbol at a file position",
    parameters: Type.Object({ ...PositionFields, scope: ScopeField }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const init = await astService.tryEnsure();
      if (!init.ok) {
        return {
          content: [{ type: "text" as const, text: `ast-tools unavailable: ${init.reason}` }],
          details: { degraded: true, reason: init.reason }
        };
      }
      const result = init.value.inspectAst(params, { cwd: resolveCwd(ctx) });
      trace("ast_inspect", { path: result.path, canRename: result.canRename });
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }], details: result as unknown as Record<string, unknown> };
    }
  });

  pi.registerTool({
    name: "ast_rename",
    label: "AST Rename",
    defaultActive: false,
    description: "Preview or safely apply a TypeScript or JavaScript symbol rename. Applying requires fresh hash evidence from preview.",
    promptSnippet: "Preview or apply a hash-checked AST symbol rename",
    promptGuidelines: [
      "Call ast_rename with apply=false first and use its expectedHash or expectedHashes for a later apply=true call.",
      "The target must be a JavaScript or TypeScript file in the workspace. The default scope is file; pass scope=workspace only when cross-file references should be renamed."
    ],
    parameters: Type.Object({
      ...PositionFields,
      newName: Type.String({ minLength: 1, description: "New JavaScript identifier" }),
      apply: Type.Optional(Type.Boolean({ default: false, description: "Write the rename; requires expectedHash" })),
      scope: ScopeField,
      expectedHash: Type.Optional(Type.String({ minLength: 64, maxLength: 64, description: "SHA-256 returned by a fresh single-file preview" })),
      expectedHashes: Type.Optional(Type.Object({}, { additionalProperties: true, description: "Per-file SHA-256 hashes returned by a fresh workspace preview" })),
      verify: Type.Optional(Type.Union([Type.Literal("tsc")], { description: "Run a TypeScript type check after applying the rename and report the result" }))
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const init = await astService.tryEnsure();
      if (!init.ok) {
        return {
          content: [{ type: "text" as const, text: `ast-tools unavailable: ${init.reason}` }],
          details: { degraded: true, reason: init.reason }
        };
      }
      const result = init.value.renameAst(params, { cwd: resolveCwd(ctx) });
      trace("ast_rename", { path: result.path, scope: result.scope, applied: result.applied, editCount: result.editCount, fileCount: result.files?.length ?? 1 });
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }], details: result as unknown as Record<string, unknown> };
    }
  });

  pi.on("session_start", async (_event, ctx) => {
    context = ctx;
    services.configure(ctx.cwd);
    services.status.set(ctx, "equaxis-ast", "AST ready");
    trace("ast_tools_started", { lazy: true });
  });

  pi.on("session_shutdown", async () => {
    await astService.dispose();
    context = undefined;
  });
}