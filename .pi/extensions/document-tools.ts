import path from "node:path";
import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createExtensionRuntimeServices } from "../../src/extension-runtime-services.mjs";
import { createLazyService } from "../../src/lazy-lifecycle.mjs";
import { matchProtectedPathWithRealpath } from "../../src/policy/path-protection.mjs";

/**
 * 通用文档与结构化数据工具扩展（惰性加载 src/document-parser.mjs）。
 * 支持安全检查与聚合查询 CSV/TSV/XLSX/DOCX/PPTX/PDF/JSON/JSONL/HTML/Markdown 文档，
 * 全程保持 defaultActive: false（通过 tool_search 按需激活，保护 KV Prefix Cache）。
 */
export default function equaxisDocumentTools(pi: ExtensionAPI): void {
  const services = createExtensionRuntimeServices({ cwd: process.cwd(), extensionId: "document-tools", pi });
  const parserService = createLazyService({
    name: "document-tools",
    owner: pi,
    load: async () => await import("../../src/document-parser.mjs")
  });

  function syncWorkspace(ctx?: Pick<ExtensionContext, "cwd">): void {
    if (ctx?.cwd && path.resolve(ctx.cwd) !== services.cwd) {
      services.configure(ctx.cwd);
    }
  }

  function assertNotProtected(targetPath: string): void {
    const protectPaths = services.config.reliability?.protectPaths ?? [];
    if (matchProtectedPathWithRealpath(targetPath, protectPaths, services.paths.workspace, { exemptEnvTemplate: true })) {
      throw new Error(`Protected path cannot be inspected by document tools: ${targetPath}`);
    }
  }

  pi.registerTool({
    name: "document_inspect",
    label: "Inspect Document",
    defaultActive: false,
    description:
      "Inspect structured office & data documents inside the workspace (CSV, TSV, XLSX, DOCX, PPTX, PDF, JSON, JSONL, HTML, Markdown/TXT) without flooding context. Returns schema/column stats, outlines, or clean extracted text.",
    parameters: Type.Object({
      path: Type.String({ minLength: 1, description: "Workspace-relative file path to inspect" }),
      sheet: Type.Optional(Type.String({ description: "Optional XLSX worksheet name" })),
      previewRows: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, default: 10 })),
      maxChars: Type.Optional(Type.Integer({ minimum: 500, maximum: 64000, default: 16000 }))
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx): Promise<AgentToolResult<Record<string, unknown>>> {
      syncWorkspace(ctx);
      assertNotProtected(params.path);
      const mod = await parserService.ensure();
      const result = mod.inspectDocument({
        projectRoot: services.paths.workspace,
        filePath: params.path,
        sheet: params.sheet,
        previewRows: params.previewRows,
        maxChars: params.maxChars
      });
      services.trace.record(ctx ?? ({} as ExtensionContext), "document_inspected", {
        path: result.path,
        format: result.format,
        sizeBytes: result.sizeBytes
      });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        details: result as Record<string, unknown>
      };
    }
  });

  pi.registerTool({
    name: "document_query",
    label: "Query Tabular Document",
    defaultActive: false,
    description:
      "Filter, group, aggregate (count/sum/avg/min/max), and sort rows in CSV, TSV, XLSX, JSONL, or JSON array files inside the workspace.",
    parameters: Type.Object({
      path: Type.String({ minLength: 1, description: "Workspace-relative tabular file path" }),
      sheet: Type.Optional(Type.String({ description: "Optional XLSX worksheet name" })),
      where: Type.Optional(
        Type.Array(
          Type.Object({
            column: Type.String({ minLength: 1 }),
            op: Type.Union([
              Type.Literal("eq"),
              Type.Literal("neq"),
              Type.Literal("contains"),
              Type.Literal("gt"),
              Type.Literal("gte"),
              Type.Literal("lt"),
              Type.Literal("lte")
            ]),
            value: Type.Union([Type.String(), Type.Number(), Type.Boolean()])
          })
        )
      ),
      groupBy: Type.Optional(Type.String({ description: "Optional column name to group by" })),
      aggregateColumn: Type.Optional(Type.String({ description: "Optional numeric column for sum/avg/min/max" })),
      sortBy: Type.Optional(Type.String({ description: "Column name (or 'count'/'sum'/'avg' when grouping)" })),
      sortOrder: Type.Optional(Type.Union([Type.Literal("asc"), Type.Literal("desc")], { default: "desc" })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, default: 25 }))
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx): Promise<AgentToolResult<Record<string, unknown>>> {
      syncWorkspace(ctx);
      assertNotProtected(params.path);
      const mod = await parserService.ensure();
      const result = mod.queryStructuredDocument({
        projectRoot: services.paths.workspace,
        filePath: params.path,
        sheet: params.sheet,
        where: params.where,
        groupBy: params.groupBy,
        aggregateColumn: params.aggregateColumn,
        sortBy: params.sortBy,
        sortOrder: params.sortOrder,
        limit: params.limit
      });
      services.trace.record(ctx ?? ({} as ExtensionContext), "document_queried", {
        path: result.path,
        format: result.format,
        matchedRows: result.matchedRows
      });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        details: result as Record<string, unknown>
      };
    }
  });

  pi.on("session_shutdown", async () => {
    await parserService.dispose();
  });
}
