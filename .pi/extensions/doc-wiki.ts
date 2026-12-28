import fs from "node:fs";
import path from "node:path";
import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { resolveProjectRuntimeDir } from "#protocol/equaxis-paths";
import { assertPathInsideBase } from "#protocol/path-safety";
import { createExtensionRuntimeServices } from "../../src/extension-runtime-services.mjs";
import { createLazyService } from "../../src/lazy-lifecycle.mjs";

interface WikiConfig {
  enabled: boolean;
  rootDir: string;
  includeDirs: string[];
  extensions: string[];
  maxFiles: number;
}

interface DocIndex {
  schemaVersion: number;
  builtAt: string;
  pages: Array<{ id: string; title: string; level: number; body: string; path: string; source: string; type: string }>;
  linkEdges: Array<{ from: string; to: string }>;
  danglingCount: number;
  fileFingerprints?: Record<string, { size: number; mtimeMs: number }>;
  stats: { pages: number; docs: number; linkEdges: number; dangling: number };
}

interface WikiDetails {
  enabled: boolean;
  stats: DocIndex["stats"] | null;
  builtAt: string | null;
  indexFile: string | null;
}

function isMarkdown(filePath: string, extensions: string[]): boolean {
  return extensions.some((ext) => filePath.toLowerCase().endsWith(ext.toLowerCase()));
}

function normalizeCwdKey(cwd: string): string {
  const resolved = path.resolve(cwd);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function resolveWorkspaceDocPath(
  projectRoot: string,
  relativePath: string,
  label: string
): { absPath: string; realPath: string } {
  const checked = assertPathInsideBase(relativePath, projectRoot);
  const leafStat = fs.lstatSync(checked.absPath, { throwIfNoEntry: false });
  if (leafStat?.isSymbolicLink()) {
    throw new Error(`${label} cannot follow symlink outside or inside workspace: ${relativePath}`);
  }
  return { absPath: checked.absPath, realPath: checked.realPath };
}

/**
 * Wiki document index (TencentDB llm_wiki asset, deterministic slice):
 * markdown docs → structured pages + [[wikilinks]] graph, keyword search and
 * multi-hop link retrieval — queried on demand, never injected.
 */
export default function equaxisDocWiki(pi: ExtensionAPI): void {
  const services = createExtensionRuntimeServices({ cwd: process.cwd(), extensionId: "doc-wiki", pi });
  let config = services.config.wiki as WikiConfig;

  // 延迟到首次工具/命令查询时再导入 doc-index.mjs
  const docWikiService = createLazyService({
    name: "doc-wiki",
    owner: pi,
    load: async () => await import("../../src/doc-index.mjs")
  });

  function syncWorkspace(ctx?: Pick<ExtensionContext, "cwd">): void {
    if (ctx?.cwd && normalizeCwdKey(ctx.cwd) !== normalizeCwdKey(services.cwd)) {
      services.configure(ctx.cwd);
      config = services.config.wiki as WikiConfig;
    }
  }

  function trace(ctx: ExtensionContext, event: string, data: Record<string, unknown> = {}): void {
    services.trace.record(ctx, event, data);
  }

  function indexFile(): string {
    const dir = resolveProjectRuntimeDir(path.resolve(services.paths.workspace), {
      rawDir: config.rootDir,
      defaultSubdir: "wiki"
    });
    return path.join(dir, "index.json");
  }

  function isIndexStale(index: DocIndex | null, mod: DocIndexModule): boolean {
    if (!index) return true;
    const builtMs = Date.parse(String(index.builtAt ?? ""));
    if (!Number.isFinite(builtMs)) return true;
    const files = mod.collectDocFiles(services.paths.workspace, {
      includeDirs: config.includeDirs,
      extensions: config.extensions,
      maxFiles: config.maxFiles,
      fallbackToWorkspaceRoot: true
    });
    if (files.length !== (index.stats?.docs ?? 0)) return true;
    const fingerprints =
      index.fileFingerprints && typeof index.fileFingerprints === "object" && !Array.isArray(index.fileFingerprints)
        ? index.fileFingerprints
        : null;
    const indexedPaths = new Set(
      (index.pages ?? []).map((page) => String(page.path ?? "").replaceAll("\\", "/").toLowerCase())
    );
    for (const file of files) {
      const relKey = path.relative(services.paths.workspace, file).replaceAll("\\", "/").toLowerCase();
      if (!indexedPaths.has(relKey) && !(fingerprints && Object.prototype.hasOwnProperty.call(fingerprints, relKey))) {
        return true;
      }
      try {
        const st = fs.statSync(file);
        if (st.mtimeMs > builtMs) return true;
        const fp = fingerprints?.[relKey];
        if (fp && (st.size !== fp.size || Math.abs(st.mtimeMs - fp.mtimeMs) >= 1)) {
          return true;
        }
      } catch {
        // catch-ok: 文件 stat 失败视为索引过期以触发安全重建
        return true;
      }
    }
    return false;
  }

  function readIndexStatusMeta(): { stats?: DocIndex["stats"] } | null {
    try {
      const raw = JSON.parse(fs.readFileSync(indexFile(), "utf8")) as { schemaVersion?: number; stats?: DocIndex["stats"] };
      if (!raw || raw.schemaVersion !== 1 || !raw.stats) return null;
      return raw;
    } catch {
      return null;
    }
  }

  type DocIndexModule = typeof import("../../src/doc-index.mjs");

  function loadIndex(mod: DocIndexModule): DocIndex | null {
    if (!config.enabled) return null;
    return mod.loadDocIndex(mod.docIndexPath(services.paths.workspace, config.rootDir)) as DocIndex | null;
  }

  function buildFromPaths(mod: DocIndexModule, paths: string[]): DocIndex {
    const docs: Array<{ text: string; path: string; size?: number; mtimeMs?: number }> = [];
    for (const relativePath of paths) {
      const resolved = resolveWorkspaceDocPath(services.paths.workspace, relativePath, "wiki ingest path");
      const st = fs.statSync(resolved.realPath);
      if (!st.isFile()) throw new Error(`not a regular file: ${relativePath}`);
      if (!isMarkdown(resolved.realPath, config.extensions)) throw new Error(`not a markdown file: ${relativePath}`);
      const text = fs.readFileSync(resolved.realPath, "utf8");
      const normalizedRel = path.relative(services.paths.workspace, resolved.absPath).replaceAll("\\", "/");
      docs.push({ text, path: normalizedRel, size: st.size, mtimeMs: st.mtimeMs });
    }
    const index = mod.buildDocIndex(docs) as DocIndex;
    mod.saveDocIndex(index, mod.docIndexPath(services.paths.workspace, config.rootDir));
    return index;
  }

  function ingestWorkspace(mod: DocIndexModule): DocIndex {
    const files = mod.collectDocFiles(services.paths.workspace, {
      includeDirs: config.includeDirs,
      extensions: config.extensions,
      maxFiles: config.maxFiles,
      fallbackToWorkspaceRoot: true
    });
    const docs = files.map((file) => {
      const st = fs.statSync(file);
      return {
        text: fs.readFileSync(file, "utf8"),
        path: path.relative(services.paths.workspace, file).replaceAll("\\", "/"),
        size: st.size,
        mtimeMs: st.mtimeMs
      };
    });
    const index = mod.buildDocIndex(docs) as DocIndex;
    mod.saveDocIndex(index, mod.docIndexPath(services.paths.workspace, config.rootDir));
    return index;
  }

  pi.registerTool({
    name: "wiki_search",
    label: "Wiki Search",
    defaultActive: false,
    description:
      "Keyword-search the document index before re-reading doc files (markdown pages split at headings with [[wikilinks]] extracted; title matches outrank body matches). Use wiki_graph with a page title seed to follow [[wikilink]] relationships.",
    parameters: Type.Object({
      query: Type.String({ minLength: 1, description: "Search query" }),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, default: 5 }))
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx): Promise<AgentToolResult<WikiDetails>> {
      syncWorkspace(ctx);
      if (!config.enabled) {
        return { content: [{ type: "text", text: "Wiki index is disabled (.equaxis/equaxis.json wiki.enabled)." }], details: { enabled: false, stats: null, builtAt: null, indexFile: null } };
      }
      const mod = await docWikiService.ensure();
      let index = loadIndex(mod);
      if (!index || isIndexStale(index, mod)) {
        index = ingestWorkspace(mod);
        trace(ctx ?? ({} as ExtensionContext), "wiki_built", { pages: index.stats.pages, docs: index.stats.docs, links: index.stats.linkEdges });
      }
      const results = mod.searchDocIndex(index, params.query, { limit: params.limit ?? 5 }) as Array<{
        pageId: string;
        title: string;
        path: string;
        score: number;
        snippet: string;
      }>;
      trace(ctx ?? ({} as ExtensionContext), "wiki_searched", { query: params.query, hits: results.length });
      const text = results.length
        ? results.map((hit) => `[${hit.pageId}] ${hit.title} (${hit.path}, score ${hit.score})\n  ${hit.snippet}`).join("\n")
        : "No matching pages.";
      return {
        content: [{ type: "text", text }],
        details: { enabled: true, stats: index.stats, builtAt: index.builtAt, indexFile: indexFile() }
      };
    }
  });

  pi.registerTool({
    name: "wiki_graph",
    label: "Wiki Graph",
    defaultActive: false,
    description: "Multi-hop [[wikilink]] graph retrieval over the document index with per-hop score decay: surface indirectly-related pages.",
    parameters: Type.Object({
      seeds: Type.Array(Type.String(), { description: "Seed page titles (e.g. ['overview']) or page ids" }),
      max_hops: Type.Optional(Type.Integer({ minimum: 1, maximum: 6, default: 2 }))
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx): Promise<AgentToolResult<WikiDetails>> {
      syncWorkspace(ctx);
      if (!config.enabled) {
        return { content: [{ type: "text", text: "Wiki index is disabled (.equaxis/equaxis.json wiki.enabled)." }], details: { enabled: false, stats: null, builtAt: null, indexFile: null } };
      }
      const mod = await docWikiService.ensure();
      let index = loadIndex(mod);
      if (!index || isIndexStale(index, mod)) {
        index = ingestWorkspace(mod);
        trace(ctx ?? ({} as ExtensionContext), "wiki_built", { pages: index.stats.pages, docs: index.stats.docs, links: index.stats.linkEdges });
      }
      const result = mod.docGraphSearch(index, params.seeds, { maxHops: params.max_hops ?? 2 }) as {
        visited: number;
        nodes: Array<{ depth: number; title: string; path?: string; score: number }>;
      };
      const text = result.visited
        ? `Wiki graph: ${result.visited} page(s) visited\n` + result.nodes.map((node) => `${"  ".repeat(node.depth)}${node.title} (${node.path ?? "?"}, score ${node.score})`).join("\n")
        : "No pages found from the given seeds.";
      return {
        content: [{ type: "text", text }],
        details: { enabled: true, stats: index.stats, builtAt: index.builtAt, indexFile: indexFile() }
      };
    }
  });

  pi.registerTool({
    name: "wiki_ingest",
    label: "Wiki Ingest",
    defaultActive: false,
    description:
      "Rebuild the document index from the configured doc directories, or from explicit workspace-relative markdown paths. Returns index stats.",
    parameters: Type.Object({
      paths: Type.Optional(Type.Array(Type.String(), { description: "Optional explicit markdown paths; default: configured includeDirs" }))
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx): Promise<AgentToolResult<WikiDetails>> {
      syncWorkspace(ctx);
      if (!config.enabled) {
        return { content: [{ type: "text", text: "Wiki index is disabled (.equaxis/equaxis.json wiki.enabled)." }], details: { enabled: false, stats: null, builtAt: null, indexFile: null } };
      }
      const mod = await docWikiService.ensure();
      const index = params.paths?.length ? buildFromPaths(mod, params.paths) : ingestWorkspace(mod);
      trace(ctx ?? ({} as ExtensionContext), "wiki_ingested", { pages: index.stats.pages, docs: index.stats.docs, links: index.stats.linkEdges, dangling: index.stats.dangling });
      return {
        content: [{ type: "text", text: `Wiki index rebuilt: ${index.stats.docs} docs, ${index.stats.pages} pages, ${index.stats.linkEdges} links, ${index.stats.dangling} dangling` }],
        details: { enabled: true, stats: index.stats, builtAt: index.builtAt, indexFile: indexFile() }
      };
    }
  });

  pi.registerCommand("equaxis-wiki", {
    description: "Show wiki index status, or rebuild with: /equaxis-wiki rebuild",
    handler: async (args, ctx) => {
      syncWorkspace(ctx);
      if (!config.enabled) {
        ctx.ui.notify("Wiki index is disabled (.equaxis/equaxis.json wiki.enabled)", "info");
        return;
      }
      const mod = await docWikiService.ensure();
      if (args.trim() === "rebuild") {
        const index = ingestWorkspace(mod);
        trace(ctx, "wiki_ingested", { pages: index.stats.pages, docs: index.stats.docs, links: index.stats.linkEdges });
        ctx.ui.notify(`Wiki index rebuilt: ${index.stats.docs} docs, ${index.stats.pages} pages, ${index.stats.linkEdges} links`, "info");
        return;
      }
      const index = loadIndex(mod);
      ctx.ui.notify(
        index
          ? `Wiki index: ${index.stats.pages} pages from ${index.stats.docs} docs, ${index.stats.linkEdges} links (${index.stats.dangling} dangling), built ${index.builtAt}\nFile: ${indexFile()}`
          : "Wiki index: not built (appears on first wiki_search, or run /equaxis-wiki rebuild)",
        "info"
      );
    }
  });

  pi.on("session_start", async (_event, ctx) => {
    services.configure(ctx.cwd);
    config = services.config.wiki as WikiConfig;
    const index = readIndexStatusMeta();
    trace(ctx, "wiki_status", {
      level: "debug",
      enabled: config.enabled,
      built: index !== null,
      stats: index?.stats ?? null,
      indexFile: indexFile(),
      lazy: true
    });
  });

  pi.on("session_shutdown", async () => {
    await docWikiService.dispose();
  });
}
