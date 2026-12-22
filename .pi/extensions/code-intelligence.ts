import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { assertPathInside, StaleEditGuard } from "#sandbox/workspace-guard";
import { createExtensionRuntimeServices, getSharedStaleEditGuard } from "../../src/extension-runtime-services.mjs";
import { createLazyService } from "../../src/lazy-lifecycle.mjs";

const DIAGNOSTIC_WAIT_CAP_MS = 2500;
const DEFAULT_DIAGNOSTIC_WAIT_MS = 1200;
const MAX_REPORTED_ERRORS = 15;
const EDIT_TOOLS = new Set(["write", "edit", "multi_edit", "ast_rename", "checkpoint_undo"]);
const SUPPORTED_LSP_EXTS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".rs", ".py", ".pyi"]);

export interface LspDiagnosticItem {
  severity?: number;
  message?: string;
  code?: string | number;
  source?: string;
  range?: {
    start?: { line?: number; character?: number };
    end?: { line?: number; character?: number };
  };
}

export interface LspPoolLike {
  didOpen(args: { filePath: string; workspaceRoot: string; text?: string; languageId?: string }): Promise<any>;
  didChange(args: { filePath: string; workspaceRoot: string; text?: string; version?: number }): Promise<any>;
  didSave(args: { filePath: string; workspaceRoot: string; text?: string }): Promise<any>;
  definition(args: { filePath: string; workspaceRoot: string; line?: number; character?: number }): Promise<any>;
  references(args: {
    filePath: string;
    workspaceRoot: string;
    line?: number;
    character?: number;
    includeDeclaration?: boolean;
  }): Promise<any>;
  hover(args: { filePath: string; workspaceRoot: string; line?: number; character?: number }): Promise<any>;
  symbols(args: { filePath?: string; workspaceRoot: string; query?: string }): Promise<any>;
  diagnostics(args: { filePath: string; workspaceRoot: string; waitMs?: number }): Promise<any>;
  getCachedDiagnostics(args: { filePath: string; workspaceRoot: string }): LspDiagnosticItem[];
  pushDocumentUpdateAndCollectDiagnostics(args: {
    filePath: string;
    workspaceRoot: string;
    text?: string;
    waitMs?: number;
  }): Promise<{ available: boolean; diagnostics: LspDiagnosticItem[]; timedOut?: boolean }>;
  pushBatchUpdatesAndCollectDiagnostics?: (args: {
    files: Array<{ filePath: string; text?: string } | string>;
    workspaceRoot: string;
    waitMs?: number;
  }) => Promise<Array<{ filePath: string; available: boolean; diagnostics: LspDiagnosticItem[]; timedOut?: boolean }>>;
  disposeAll(): Promise<void>;
}

export interface CodeIntelligenceOverrides {
  lspPool?: LspPoolLike;
  diagnosticWaitMs?: number;
  staleGuard?: StaleEditGuard;
}

const EditOperationSchema = Type.Object({
  oldText: Type.String({ minLength: 1 }),
  newText: Type.String()
});

const FileEditGroupSchema = Type.Object({
  path: Type.String({ minLength: 1 }),
  edits: Type.Array(EditOperationSchema, { minItems: 1 }),
  expectedSha256: Type.Optional(Type.String({ minLength: 64, maxLength: 64 }))
});

function diagnosticFingerprint(diag: LspDiagnosticItem): string {
  const line = diag?.range?.start?.line ?? 0;
  const char = diag?.range?.start?.character ?? 0;
  const code = diag?.code !== undefined ? String(diag.code) : "";
  const msg = String(diag?.message ?? "").trim();
  return `${line}:${char}:${code}::${msg}`;
}

function filterNewErrorDiagnostics(
  diagnostics: LspDiagnosticItem[],
  preErrorKeys: Set<string>
): LspDiagnosticItem[] {
  const fresh: LspDiagnosticItem[] = [];
  for (const diag of diagnostics ?? []) {
    if (!diag || diag.severity !== 1) continue;
    if (preErrorKeys.has(diagnosticFingerprint(diag))) continue;
    fresh.push(diag);
  }
  return fresh;
}

function extractWorkspaceEditTargets(
  toolName: string,
  input: any,
  cwd: string,
  details?: any
): Array<{ absPath: string; relPath: string }> {
  if (!EDIT_TOOLS.has(toolName)) return [];
  if (toolName === "ast_rename" && input?.apply !== true) return [];
  if (toolName === "checkpoint_undo" && (details?.dryRun === true || input?.dryRun === true)) return [];
  const rawPaths: string[] = [];
  if (input && typeof input === "object") {
    if (typeof input.path === "string" && input.path.trim()) rawPaths.push(input.path.trim());
    if (Array.isArray(input.paths)) {
      for (const p of input.paths) if (typeof p === "string" && p.trim()) rawPaths.push(p.trim());
    }
    if (Array.isArray(input.files)) {
      for (const entry of input.files) {
        if (entry && typeof entry.path === "string" && entry.path.trim()) rawPaths.push(entry.path.trim());
      }
    }
    if (toolName === "ast_rename" && input.expectedHashes && typeof input.expectedHashes === "object") {
      for (const p of Object.keys(input.expectedHashes)) if (p.trim()) rawPaths.push(p.trim());
    }
  }
  if (details && typeof details === "object") {
    if (typeof details.path === "string" && details.path.trim()) rawPaths.push(details.path.trim());
    if (Array.isArray(details.files)) {
      for (const f of details.files) {
        const p = typeof f === "string" ? f : f?.path;
        if (typeof p === "string" && p.trim()) rawPaths.push(p.trim());
      }
    }
  }
  const unique = new Map<string, { absPath: string; relPath: string }>();
  for (const raw of rawPaths) {
    try {
      const resolved = assertPathInside(raw, cwd);
      const ext = path.extname(resolved.absPath).toLowerCase();
      if (!SUPPORTED_LSP_EXTS.has(ext)) continue;
      unique.set(resolved.absPath, resolved);
    } catch {
      // catch-ok: 忽略越界路径或非法目标路径，不向外部文件推送 LSP 同步
    }
  }
  return [...unique.values()];
}

function formatErrorNote(
  collected: Array<{ relPath: string; errors: LspDiagnosticItem[] }>
): string {
  const lines: string[] = [];
  let totalErrors = 0;
  for (const item of collected) {
    for (const err of item.errors) {
      totalErrors += 1;
      if (lines.length < MAX_REPORTED_ERRORS) {
        const line = (err.range?.start?.line ?? 0) + 1;
        const col = (err.range?.start?.character ?? 0) + 1;
        const codeTag = err.code !== undefined ? ` [${String(err.code)}]` : "";
        const sourceTag = err.source ? `${err.source}: ` : "";
        lines.push(`- ${item.relPath}:${line}:${col}${codeTag} ${sourceTag}${String(err.message ?? "").trim()}`);
      }
    }
  }
  if (totalErrors === 0) return "";
  const extra = totalErrors > lines.length ? `\n...及另外 ${totalErrors - lines.length} 条新增 Error 诊断` : "";
  return `\n[LSP 新增 Error 诊断（仅限本次改动文件，共 ${totalErrors} 条）]\n${lines.join("\n")}${extra}`;
}

export default function codeIntelligenceExtension(
  pi: ExtensionAPI,
  overrides: CodeIntelligenceOverrides = {}
): void {
  const services = createExtensionRuntimeServices({
    cwd: process.cwd(),
    extensionId: "code-intelligence",
    pi
  });
  const resolveStaleGuard = (cwd: string) => overrides.staleGuard ?? getSharedStaleEditGuard(cwd);
  const preEditErrorSnapshots = new Map<string, Map<string, Set<string>>>();
  const waitMs = Math.min(
    Math.max(50, Number(overrides.diagnosticWaitMs ?? DEFAULT_DIAGNOSTIC_WAIT_MS)),
    DIAGNOSTIC_WAIT_CAP_MS
  );
  let context: ExtensionContext | undefined;
  let loadedPool: LspPoolLike | null = overrides.lspPool ?? null;

  // 惰性按需加载原子编辑与常驻 LSP 连接池，保证扩展注册阶段零子进程与重模块开销
  const editService = createLazyService({
    name: "code-edit-atomic",
    owner: pi,
    load: async () => await import("../../src/code-edit-atomic.mjs")
  });

  const lspService = createLazyService({
    name: "lsp-session-pool",
    owner: pi,
    load: async () => {
      if (overrides.lspPool) {
        loadedPool = overrides.lspPool;
        return overrides.lspPool;
      }
      const mod = await import("../../src/lsp-session-pool.mjs");
      loadedPool = mod.createLspSessionPool({
        protocolConfig: services.config.protocols?.lsp
      }) as unknown as LspPoolLike;
      return loadedPool;
    },
    dispose: async (pool) => {
      await (pool as LspPoolLike | undefined)?.disposeAll?.();
      if (loadedPool === pool) loadedPool = null;
    }
  });

  function resolveCwd(ctx?: Pick<ExtensionContext, "cwd">): string {
    const next = ctx?.cwd ?? context?.cwd;
    if (next && path.resolve(next) !== services.cwd) {
      services.configure(next);
    }
    return next ?? services.cwd;
  }

  function resolveAllowedEditRoots(cwd: string): string[] {
    const approval = services.config?.reliability?.approval;
    const externalPolicy = String(approval?.externalEditPolicy ?? "prompt").trim().toLowerCase();
    if (externalPolicy === "deny") return [];
    const rawRoots = Array.isArray(approval?.externalEditRoots) ? approval.externalEditRoots : [];
    const resolved: string[] = [];
    for (const raw of rawRoots) {
      const trimmed = typeof raw === "string" ? raw.trim() : "";
      if (!trimmed) continue;
      const abs = trimmed === "<workspace>" ? path.resolve(cwd) : path.resolve(cwd, trimmed);
      if (!resolved.includes(abs)) resolved.push(abs);
    }
    return resolved;
  }

  pi.registerTool({
    name: "multi_edit",
    label: "Multi Edit",
    description:
      "Atomically apply exact non-overlapping search-and-replace edits across one or more workspace files (rolls back on error).",
    promptSnippet: "Apply multiple atomic search-and-replace edits across one or more files",
    promptGuidelines: [
      "Use multi_edit for coordinated atomic changes across multiple files; use edit for single-file edits (including multiple disjoint edits in one call).",
      "Every oldText must match uniquely; include enough context lines when an identifier repeats."
    ],
    parameters: Type.Object({
      files: Type.Optional(Type.Array(FileEditGroupSchema, { minItems: 1 })),
      path: Type.Optional(Type.String({ minLength: 1 })),
      edits: Type.Optional(Type.Array(EditOperationSchema, { minItems: 1 })),
      normalizeTrailingWhitespace: Type.Optional(Type.Boolean({ default: false })),
      dryRun: Type.Optional(Type.Boolean({ default: false }))
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const cwd = resolveCwd(ctx);
      const init = await editService.tryEnsure();
      if (!init.ok) {
        return {
          content: [{ type: "text" as const, text: `multi_edit unavailable: ${init.reason}` }],
          details: { degraded: true, reason: init.reason },
          isError: true
        };
      }
      try {
        const result = init.value.applyMultiEdit({
          cwd,
          files: params.files,
          path: params.path,
          edits: params.edits,
          normalizeTrailingWhitespace: Boolean(params.normalizeTrailingWhitespace),
          dryRun: Boolean(params.dryRun),
          staleGuard: resolveStaleGuard(cwd),
          allowedRoots: resolveAllowedEditRoots(cwd)
        });
        if (context) {
          services.trace.record(context, "multi_edit", {
            files: result.filesChanged.length,
            edits: result.editCount
          });
        }
        return {
          content: [{ type: "text" as const, text: result.summary }],
          details: result as unknown as Record<string, unknown>
        };
      } catch (err) {
        return {
          content: [{ type: "text" as const, text: init.value.formatMultiEditFailure(err) + ((err as any)?.code === "AMBIGUOUS_MATCH" ? "\nFor symbol renames, preview ast_rename(scope=\"workspace\") first." : "") }],
          details: { code: (err as any)?.code ?? "MULTI_EDIT_ERROR", error: true },
          isError: true
        };
      }
    }
  });

  pi.registerTool({
    name: "lsp_query",
    label: "LSP Query",
    defaultActive: false,
    description:
      "Query a lazy workspace+language persistent LSP session (TS/JS, Rust, Python) for definition, references, hover, symbols, or diagnostics.",
    annotations: { readOnlyHint: true },
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("definition"),
        Type.Literal("references"),
        Type.Literal("hover"),
        Type.Literal("symbols"),
        Type.Literal("diagnostics")
      ]),
      path: Type.String({ minLength: 1, description: "Target source file path inside the workspace" }),
      line: Type.Optional(Type.Integer({ minimum: 0, description: "Zero-based source line" })),
      character: Type.Optional(Type.Integer({ minimum: 0, description: "Zero-based UTF-16 column" })),
      query: Type.Optional(Type.String({ description: "Workspace symbol query (optional for action=symbols)" }))
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const cwd = resolveCwd(ctx);
      let resolved;
      try {
        resolved = assertPathInside(params.path, cwd);
      } catch (err) {
        return {
          content: [{ type: "text" as const, text: `lsp_query rejected path: ${err instanceof Error ? err.message : String(err)}` }],
          details: { error: true },
          isError: true
        };
      }

      const init = await lspService.tryEnsure();
      if (!init.ok) {
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ available: false, reason: init.reason }) }],
          details: { available: false, reason: init.reason }
        };
      }

      const pool = init.value as LspPoolLike;
      let payload: unknown;
      if (params.action === "definition") {
        payload = await pool.definition({ filePath: resolved.absPath, workspaceRoot: cwd, line: params.line, character: params.character });
      } else if (params.action === "references") {
        payload = await pool.references({ filePath: resolved.absPath, workspaceRoot: cwd, line: params.line, character: params.character });
      } else if (params.action === "hover") {
        payload = await pool.hover({ filePath: resolved.absPath, workspaceRoot: cwd, line: params.line, character: params.character });
      } else if (params.action === "symbols") {
        payload = await pool.symbols({ filePath: resolved.absPath, workspaceRoot: cwd, query: params.query });
      } else {
        payload = await pool.diagnostics({ filePath: resolved.absPath, workspaceRoot: cwd, waitMs });
      }

      return {
        content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
        details: (payload && typeof payload === "object" ? payload : { result: payload }) as Record<string, unknown>
      };
    }
  });

  // 写前采集当前会话中目标文件已缓存的 Error 诊断指纹，供工具成功后做增量比对
  pi.on("tool_call", async (event, ctx) => {
    const cwd = resolveCwd(ctx);
    const targets = extractWorkspaceEditTargets(event.toolName, event.input, cwd);
    if (targets.length === 0) return;

    const pool = loadedPool;
    if (!pool) return;
    const perFile = new Map<string, Set<string>>();
    for (const target of targets) {
      const cached = pool.getCachedDiagnostics({ filePath: target.absPath, workspaceRoot: cwd }) ?? [];
      const keys = new Set<string>();
      for (const diag of cached) {
        if (diag?.severity === 1) keys.add(diagnosticFingerprint(diag));
      }
      perFile.set(target.absPath, keys);
    }
    preEditErrorSnapshots.set(event.toolCallId, perFile);
    if (preEditErrorSnapshots.size > 64) {
      const oldest = preEditErrorSnapshots.keys().next().value;
      if (oldest) preEditErrorSnapshots.delete(oldest);
    }
  });

  // 同步 read 快照防陈旧编辑，并在 write/edit/multi_edit 成功后推送变更且附加新增 Error 诊断提示
  pi.on("tool_result", async (event, ctx) => {
    const cwd = resolveCwd(ctx);
    if (!event.isError && event.toolName === "read") {
      const readPath = typeof (event.input as any)?.path === "string" ? (event.input as any).path.trim() : "";
      if (readPath) {
        try {
          const allowedRoots = resolveAllowedEditRoots(cwd);
          resolveStaleGuard(cwd).recordRead(readPath, cwd, allowedRoots.length ? { allowedRoots } : undefined);
        } catch {
          // catch-ok: 忽略非工作区路径或已失效路径的 read 快照记录
        }
      }
      return;
    }

    const preMap = preEditErrorSnapshots.get(event.toolCallId);
    preEditErrorSnapshots.delete(event.toolCallId);

    if (event.isError || !EDIT_TOOLS.has(event.toolName)) return;
    const targets = extractWorkspaceEditTargets(event.toolName, event.input, cwd, event.details);
    if (targets.length === 0) return;

    const init = await lspService.tryEnsure();
    if (!init.ok) return;
    const pool = init.value;

    const collected: Array<{ relPath: string; errors: LspDiagnosticItem[] }> = [];
    if (typeof pool.pushBatchUpdatesAndCollectDiagnostics === "function" && targets.length > 1) {
      const batchRes = await pool.pushBatchUpdatesAndCollectDiagnostics({
        files: targets.map((t) => ({ filePath: t.absPath })),
        workspaceRoot: cwd,
        waitMs
      });
      for (let i = 0; i < targets.length; i += 1) {
        const target = targets[i];
        const res = batchRes[i];
        if (!res?.available) continue;
        const preKeys = preMap?.get(target.absPath) ?? new Set<string>();
        const newErrors = filterNewErrorDiagnostics(res.diagnostics ?? [], preKeys);
        if (newErrors.length > 0) {
          collected.push({ relPath: target.relPath, errors: newErrors });
        }
      }
    } else {
      const results = await Promise.all(
        targets.map(async (target) => ({
          target,
          res: await pool.pushDocumentUpdateAndCollectDiagnostics({
            filePath: target.absPath,
            workspaceRoot: cwd,
            waitMs
          })
        }))
      );
      for (const { target, res } of results) {
        if (!res?.available) continue;
        const preKeys = preMap?.get(target.absPath) ?? new Set<string>();
        const newErrors = filterNewErrorDiagnostics(res.diagnostics ?? [], preKeys);
        if (newErrors.length > 0) {
          collected.push({ relPath: target.relPath, errors: newErrors });
        }
      }
    }

    const note = formatErrorNote(collected);
    if (!note) return;

    const existingContent = Array.isArray(event.content) ? [...event.content] : [];
    return {
      content: [...existingContent, { type: "text" as const, text: note }],
      ...(event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {}),
      ...(event.details !== undefined ? { details: event.details } : {}),
      isError: false
    };
  });

  pi.on("session_start", async (_event, ctx) => {
    context = ctx;
    services.configure(ctx.cwd);
    services.status.set(ctx, "equaxis-codeintel", "CodeIntel ready");
  });

  pi.on("session_shutdown", async () => {
    preEditErrorSnapshots.clear();
    resolveStaleGuard(context?.cwd ?? services.cwd).clear();
    await lspService.dispose();
    await editService.dispose();
    context = undefined;
  });
}
