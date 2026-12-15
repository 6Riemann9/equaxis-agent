import fs from "node:fs";
import path from "node:path";
import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { listProjectRuntimeCandidateDirs, resolveProjectRuntimeDir } from "#protocol/equaxis-paths";
import { createExtensionRuntimeServices } from "../../src/extension-runtime-services.mjs";
import { createLazyService } from "../../src/lazy-lifecycle.mjs";

const MUTATING_TOOLS = new Set(["write", "edit", "multi_edit", "apply_patch", "ast_rename", "checkpoint_undo"]);

interface CodeGraphConfig {
  enabled: boolean;
  rootDir: string;
  includeDirs: string[];
  maxFiles: number;
  rebuildIfStaleMs: number;
}

interface CodeSymbol {
  id: string;
  name: string;
  kind: string;
  qualifiedName: string;
  file: string;
  startLine: number;
  endLine: number;
  doc: string;
  exported: boolean;
}

interface CodeGraphIndex {
  schemaVersion: number;
  cwd: string;
  builtAt: string;
  files: Array<{
    path: string;
    imports: Array<{ target: string; external: boolean; unresolved?: boolean }>;
    importsExternal: string[];
    exports: string[];
  }>;
  symbols: CodeSymbol[];
  calls: Array<{ from: string | null; to: string; resolved: string[]; line: number; ambiguous: boolean; fromFile: string }>;
  stats: { files: number; symbols: number; importEdges: number; callEdges: number; externalImports: number };
}

const QUERY_KINDS = ["callers", "callees", "importers", "exports", "find", "impact", "dead_code", "edit_overlay"] as const;
type QueryKind = (typeof QUERY_KINDS)[number];

interface CodeGraphStats {
  files: number;
  symbols: number;
  importEdges: number;
  callEdges: number;
  externalImports: number;
}

interface QueryDetails {
  enabled: boolean;
  rebuilt: boolean;
  stats: CodeGraphStats | null;
}

interface RebuildDetails {
  enabled: boolean;
  stats: CodeGraphStats | null;
  file: string | null;
}

function isQueryKind(value: string): value is QueryKind {
  return (QUERY_KINDS as readonly string[]).includes(value);
}

/**
 * CodeGraph (TencentDB-Agent-Memory CodeGraph asset + code-graph-rag minimal
 * slice): a persistent symbol/import/call index over the workspace, queried
 * on demand instead of injected. The index is a deterministic JSON file
 * rebuilt from the TypeScript compiler API; queries are pure reachability
 * walks (callers/callees, importers, change-impact closure, dead-code).
 *
 * Knowledge is called on demand as tools, not injected wholesale — the same
 * InjectionMode=reference choice TencentDB's loadout resolver makes.
 */
export default function equaxisCodeGraph(pi: ExtensionAPI): void {
  const services = createExtensionRuntimeServices({ cwd: process.cwd(), extensionId: "code-graph", pi });
  let config = services.config.codeGraph as CodeGraphConfig;
  let cachedIndex: CodeGraphIndex | null = null;
  let cachedIndexPath = "";
  const dirtyFiles = new Set<string>();

  // 延迟到首次工具/命令查询时再导入 code-index.mjs（含 typescript 重依赖）
  const codeGraphService = createLazyService({
    name: "code-graph",
    owner: pi,
    load: async () => await import("../../src/code-index.mjs")
  });

  function syncWorkspace(ctx?: Pick<ExtensionContext, "cwd">): void {
    if (ctx?.cwd && path.resolve(ctx.cwd) !== services.cwd) {
      services.configure(ctx.cwd);
      config = services.config.codeGraph as CodeGraphConfig;
      cachedIndex = null;
      cachedIndexPath = "";
      dirtyFiles.clear();
    }
  }

  function trace(ctx: ExtensionContext, event: string, data: Record<string, unknown> = {}): void {
    services.trace.record(ctx, event, data);
  }

  function indexFile(): string {
    const primaryDir = resolveProjectRuntimeDir(services.paths.workspace, {
      rawDir: config.rootDir,
      defaultSubdir: "code-graph"
    });
    const primary = path.join(primaryDir, "index.json");
    if (fs.existsSync(primary)) return primary;
    for (const candDir of listProjectRuntimeCandidateDirs(services.paths.workspace, {
      rawDir: config.rootDir,
      defaultSubdir: "code-graph"
    })) {
      const candidate = path.join(candDir, "index.json");
      if (fs.existsSync(candidate)) return candidate;
    }
    return primary;
  }

  function readIndexStatusMeta(): { builtAt?: string; stats?: CodeGraphStats | null } | null {
    try {
      const target = indexFile();
      const stat = fs.statSync(target);
      if (stat.size > 512 * 1024) {
        return { builtAt: stat.mtime.toISOString(), stats: null };
      }
      const raw = JSON.parse(fs.readFileSync(target, "utf8")) as { schemaVersion?: number; builtAt?: string; stats?: CodeGraphStats };
      if (!raw || raw.schemaVersion !== 1 || !raw.stats) return null;
      return raw;
    } catch {
      // catch-ok: 索引文件尚不存在或损坏时按未构建状态安全回退。
      return null;
    }
  }

  type CodeIndexModule = typeof import("../../src/code-index.mjs");

  function loadOrBuild(mod: CodeIndexModule): { index: CodeGraphIndex | null; rebuilt: boolean } {
    if (!config.enabled) return { index: null, rebuilt: false };
    const file = mod.codeIndexPath(services.paths.workspace, config.rootDir);
    const existing = (cachedIndex && cachedIndexPath === file ? cachedIndex : mod.loadCodeIndex(file)) as unknown as CodeGraphIndex | null;
    if (existing && mod.isIndexFresh(existing, { maxAgeMs: config.rebuildIfStaleMs })) {
      if (dirtyFiles.size === 0) {
        cachedIndex = existing;
        cachedIndexPath = file;
        return { index: existing, rebuilt: false };
      }
      if (dirtyFiles.size <= 25) {
        const changed = [...dirtyFiles];
        dirtyFiles.clear();
        const updated = mod.updateFilesInIndex(existing, services.paths.workspace, changed) as unknown as CodeGraphIndex;
        mod.saveCodeIndex(updated, file);
        cachedIndex = updated;
        cachedIndexPath = file;
        return { index: updated, rebuilt: true };
      }
    }
    dirtyFiles.clear();
    const index = mod.buildCodeIndex({
      cwd: services.paths.workspace,
      includeDirs: config.includeDirs,
      maxFiles: config.maxFiles
    }) as unknown as CodeGraphIndex;
    mod.saveCodeIndex(index, file);
    cachedIndex = index;
    cachedIndexPath = file;
    return { index, rebuilt: true };
  }

  function runQuery(mod: CodeIndexModule, index: CodeGraphIndex, kind: string, target: string, entryRoots: string[]): Record<string, unknown> {
    switch (kind) {
      case "callers": {
        if (!target) throw new Error("callers requires target (symbol name or file::Name id)");
        return { callers: mod.queryCallers(index, target) };
      }
      case "callees": {
        if (!target) throw new Error("callees requires target (symbol name or file::Name id)");
        return { callees: mod.queryCallees(index, target) };
      }
      case "importers": {
        if (!target) throw new Error("importers requires target (workspace-relative file path)");
        return { importers: mod.queryImporters(index, target) };
      }
      case "exports": {
        if (!target) throw new Error("exports requires target (workspace-relative file path)");
        return { exports: mod.queryExports(index, target) };
      }
      case "find": {
        if (!target) throw new Error("find requires target (symbol name substring)");
        const symbols = index.symbols
          .filter((symbol) => symbol.name.includes(target))
          .slice(0, 50)
          .map((symbol) => ({ id: symbol.id, name: symbol.name, kind: symbol.kind, qualifiedName: symbol.qualifiedName, file: symbol.file, startLine: symbol.startLine, endLine: symbol.endLine, doc: symbol.doc, exported: symbol.exported }));
        return { symbols };
      }
      case "impact": {
        if (!target) throw new Error("impact requires target (symbol name, file::Name id, or file path)");
        const closure = mod.impactClosure(index, target);
        if (!closure.found) throw new Error(`target not found in index: ${target}`);
        return { impact: closure };
      }
      case "dead_code": {
        return mod.deadCodeReport(index, { entryRoots });
      }
      case "edit_overlay": {
        const edits = mod.collectEditedFilesFromCheckpoints(services.paths.workspace);
        return { overlay: mod.overlayTraceEdits(index, edits) };
      }
      default:
        throw new Error(`unknown query kind: ${kind}`);
    }
  }

  function summary(prefix: string, index: { stats: CodeGraphStats; builtAt?: string } | null): string {
    if (!index) return `${prefix}: disabled`;
    return `${prefix}: ${index.stats.files} files, ${index.stats.symbols} symbols, ${index.stats.importEdges} import edges, ${index.stats.callEdges} call edges (built ${index.builtAt ?? "unknown"})`;
  }

  pi.registerTool({
    name: "code_graph_query",
    label: "Code Graph Query",
    defaultActive: false,
    description:
      "Query the workspace code knowledge graph before refactoring (kind=impact for transitive dependents, dead_code with entryRoots, callers/callees of a symbol, importers/exports of a file, find symbols, or edit_overlay). Rebuilds the index automatically when stale.",
    parameters: Type.Object({
      kind: Type.String({ description: `One of: ${QUERY_KINDS.join(", ")}` }),
      target: Type.Optional(Type.String({ description: "Symbol name, symbol id (file::Name), or workspace-relative file path" })),
      entryRoots: Type.Optional(Type.Array(Type.String(), { description: "Entry files (workspace-relative) for dead-code analysis" }))
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx): Promise<AgentToolResult<QueryDetails>> {
      syncWorkspace(ctx);
      if (!config.enabled) {
        return { content: [{ type: "text", text: "Code graph is disabled (.equaxis/equaxis.json codeGraph.enabled)." }], details: { enabled: false, rebuilt: false, stats: null } };
      }
      const mod = await codeGraphService.ensure();
      const { index, rebuilt } = loadOrBuild(mod);
      if (!index) {
        return { content: [{ type: "text", text: "Code graph is disabled (.equaxis/equaxis.json codeGraph.enabled)." }], details: { enabled: false, rebuilt: false, stats: null } };
      }
      if (!isQueryKind(params.kind)) {
        throw new Error(`unknown query kind: ${params.kind}; expected one of ${QUERY_KINDS.join(", ")}`);
      }
      const result = runQuery(mod, index, params.kind, params.target ?? "", params.entryRoots ?? []);
      trace(ctx ?? ({} as ExtensionContext), "code_graph_queried", { kind: params.kind, target: params.target ?? "", rebuilt });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        details: { enabled: true, rebuilt, stats: index.stats }
      };
    }
  });

  pi.registerTool({
    name: "code_graph_rebuild",
    label: "Code Graph Rebuild",
    defaultActive: false,
    description: "Force a full rebuild of the workspace code knowledge graph index.",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx): Promise<AgentToolResult<RebuildDetails>> {
      syncWorkspace(ctx);
      if (!config.enabled) {
        return { content: [{ type: "text", text: "Code graph is disabled (.equaxis/equaxis.json codeGraph.enabled)." }], details: { enabled: false, stats: null, file: null } };
      }
      const mod = await codeGraphService.ensure();
      dirtyFiles.clear();
      const index = mod.buildCodeIndex({
        cwd: services.paths.workspace,
        includeDirs: config.includeDirs,
        maxFiles: config.maxFiles
      }) as unknown as CodeGraphIndex;
      const file = mod.saveCodeIndex(index, mod.codeIndexPath(services.paths.workspace, config.rootDir));
      cachedIndex = index;
      cachedIndexPath = file;
      trace(ctx ?? ({} as ExtensionContext), "code_graph_rebuilt", { files: index.stats.files, symbols: index.stats.symbols, calls: index.stats.callEdges });
      return {
        content: [{ type: "text", text: summary("Code graph rebuilt", index) }],
        details: { enabled: true, stats: index.stats, file }
      };
    }
  });

  pi.registerCommand("equaxis-code-graph", {
    description: "Show code graph status, or rebuild with: /equaxis-code-graph rebuild",
    handler: async (args, ctx) => {
      syncWorkspace(ctx);
      if (!config.enabled) {
        ctx.ui.notify("Code graph is disabled (.equaxis/equaxis.json codeGraph.enabled)", "info");
        return;
      }
      const mod = await codeGraphService.ensure();
      const targetFile = mod.codeIndexPath(services.paths.workspace, config.rootDir);
      if (args.trim() === "rebuild") {
        dirtyFiles.clear();
        const index = mod.buildCodeIndex({
          cwd: services.paths.workspace,
          includeDirs: config.includeDirs,
          maxFiles: config.maxFiles
        }) as unknown as CodeGraphIndex;
        mod.saveCodeIndex(index, targetFile);
        cachedIndex = index;
        cachedIndexPath = targetFile;
        trace(ctx, "code_graph_rebuilt", { files: index.stats.files, symbols: index.stats.symbols, calls: index.stats.callEdges });
        ctx.ui.notify(summary("Code graph rebuilt", index), "info");
        return;
      }
      const existing = mod.loadCodeIndex(targetFile);
      ctx.ui.notify(
        existing
          ? `${summary("Code graph", existing)}\nFile: ${targetFile}\nStale: ${mod.isIndexFresh(existing, { maxAgeMs: config.rebuildIfStaleMs }) ? "no" : "yes (rebuild with /equaxis-code-graph rebuild)"}`
          : `Code graph: not built yet (index appears on first code_graph_query, or run /equaxis-code-graph rebuild)`,
        "info"
      );
    }
  });

  pi.on("session_start", async (_event, ctx) => {
    services.configure(ctx.cwd);
    config = services.config.codeGraph as CodeGraphConfig;
    const existing = readIndexStatusMeta();
    const builtMs = existing?.builtAt ? Date.parse(existing.builtAt) : NaN;
    const stale = existing ? (!Number.isFinite(builtMs) || Date.now() - builtMs > config.rebuildIfStaleMs) : null;
    trace(ctx, "code_graph_status", {
      level: "debug",
      enabled: config.enabled,
      built: existing !== null,
      stale,
      stats: existing?.stats ?? null,
      indexFile: indexFile(),
      lazy: true
    });
  });

  pi.on("tool_result", async (event, ctx) => {
    if (event.isError || !MUTATING_TOOLS.has(event.toolName)) return;
    syncWorkspace(ctx);
    const input = (event.input && typeof event.input === "object" ? event.input : {}) as Record<string, any>;
    const pushPath = (raw: unknown) => {
      if (typeof raw === "string" && raw.trim()) dirtyFiles.add(raw.trim());
    };
    pushPath(input.path);
    if (Array.isArray(input.paths)) for (const p of input.paths) pushPath(p);
    if (Array.isArray(input.files)) for (const f of input.files) pushPath(f?.path);
    if (input.expectedHashes && typeof input.expectedHashes === "object") {
      for (const p of Object.keys(input.expectedHashes)) pushPath(p);
    }
    const details = (event.details && typeof event.details === "object" ? event.details : {}) as Record<string, any>;
    if (Array.isArray(details.files)) {
      for (const f of details.files) pushPath(typeof f === "string" ? f : f?.path);
    }
  });

  pi.on("session_shutdown", async () => {
    cachedIndex = null;
    cachedIndexPath = "";
    dirtyFiles.clear();
    await codeGraphService.dispose();
  });
}
