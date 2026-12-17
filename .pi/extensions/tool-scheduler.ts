import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createLazyService } from "../../src/lazy-lifecycle.mjs";

interface ToolSchedulerExtensionOptions {
  loadScheduler?: () => Promise<typeof import("../../src/tool-scheduler.mjs")>;
  loadContentSearch?: () => Promise<typeof import("../../src/content-search.mjs")>;
}

const TASK = Type.Object({
  id: Type.String({ minLength: 1 }),
  toolName: Type.String({ minLength: 1 }),
  dependsOn: Type.Optional(Type.Array(Type.String())),
  readOnly: Type.Optional(Type.Boolean({ default: true })),
  risk: Type.Optional(Type.String()),
  priority: Type.Optional(Type.Number()),
  estimatedMs: Type.Optional(Type.Number({ minimum: 0 }))
});

const BATCH_QUERY = Type.Object({
  id: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 80,
      description: "Optional query label (duplicate IDs are permitted and attributed independently in order)"
    })
  ),
  pattern: Type.String({ minLength: 1, description: "Search pattern (regex or literal string)" }),
  path: Type.Optional(
    Type.String({
      description:
        "Workspace-relative directory or file to search (explicit file takes precedence over glob; protectPaths still enforced)"
    })
  ),
  glob: Type.Optional(Type.String({ description: "Optional glob filter for directory searches relative to search path" })),
  ignoreCase: Type.Optional(Type.Boolean()),
  literal: Type.Optional(Type.Boolean()),
  context: Type.Optional(Type.Integer({ minimum: 0, maximum: 20 })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000 }))
});

export default function toolSchedulerExtension(pi: ExtensionAPI, options: ToolSchedulerExtensionOptions = {}): void {
  // 注册阶段保持 idle，首次提交 tool_schedule 时才动态加载调度器模块
  const schedulerService = createLazyService({
    name: "tool-scheduler",
    owner: pi,
    load: options.loadScheduler ?? (() => import("../../src/tool-scheduler.mjs"))
  });

  // 仅在首次调用 grep_batch 时懒加载常驻检索与运行态配置服务
  let searchServices: any = null;
  let searchModRef: typeof import("../../src/content-search.mjs") | null = null;
  const searchService = createLazyService({
    name: "content-search",
    owner: pi,
    load: async () => {
      const mod = await (options.loadContentSearch ? options.loadContentSearch() : import("../../src/content-search.mjs"));
      const svcMod = await import("../../src/extension-runtime-services.mjs");
      searchModRef = mod;
      return { mod, svcMod };
    },
    dispose: async () => {
      if (searchModRef?.disposeResidentSearchClient) {
        await searchModRef.disposeResidentSearchClient().catch(() => {
          // catch-ok: 会话退出清理常驻搜索进程时忽略已关闭异常
        });
      }
      if (searchServices?.dispose) {
        await searchServices.dispose().catch(() => {
          // catch-ok: 会话退出销毁扩展遥测服务时忽略重复释放
        });
      }
      searchServices = null;
    }
  });

  pi.registerTool({
    name: "tool_schedule",
    label: "Tool Schedule",
    defaultActive: false,
    description:
      "Build a safe execution schedule when a request needs two or more tool calls with dependencies and concurrency limits (read-only independent tasks run in parallel; writes and high-risk tasks run sequentially).",
    parameters: Type.Object({
      tasks: Type.Array(TASK, { minItems: 1, maxItems: 50 }),
      maxConcurrency: Type.Optional(Type.Integer({ minimum: 1, maximum: 8, default: 4 }))
    }),
    async execute(_toolCallId, params) {
      const init = await schedulerService.tryEnsure();
      if (!init.ok) {
        return {
          content: [{ type: "text", text: `Tool scheduler unavailable (${init.status}): ${init.reason}` }],
          details: {
            waves: [],
            waveCount: 0,
            maxParallelism: 0,
            estimatedCriticalPathMs: 0,
            ok: false,
            degraded: true,
            service: schedulerService.name,
            status: init.status,
            reason: init.reason
          }
        };
      }
      try {
        const schedule = init.value.scheduleTools(params.tasks, params);
        return {
          content: [{ type: "text", text: JSON.stringify(schedule, null, 2) }],
          details: schedule
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: `Schedule rejected: ${String(error)}` }],
          details: { waves: [], waveCount: 0, maxParallelism: 0, estimatedCriticalPathMs: 0, error: String(error) }
        };
      }
    }
  });

  pi.registerTool({
    name: "grep_batch",
    label: "Batch Content Search",
    defaultActive: false,
    description:
      "Run multiple read-only content grep queries across the workspace in one governed pass (powered by resident equaxis-native search or single-process ripgrep fallback), preserving per-query match ownership and protectPaths boundaries.",
    parameters: Type.Object({
      queries: Type.Array(BATCH_QUERY, { minItems: 1, maxItems: 20 }),
      engine: Type.Optional(Type.Union([Type.Literal("auto"), Type.Literal("native"), Type.Literal("rg")]))
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const init = await searchService.tryEnsure();
      if (!init.ok) {
        return {
          content: [{ type: "text", text: `Content search unavailable (${init.status}): ${init.reason}` }],
          details: {
            ok: false,
            degraded: true,
            service: searchService.name,
            status: init.status,
            reason: init.reason
          }
        };
      }

      const cwd = ctx?.cwd || process.cwd();
      if (!searchServices) {
        searchServices = init.value.svcMod.createExtensionRuntimeServices({
          cwd,
          extensionId: "tool-scheduler",
          pi
        });
      } else {
        searchServices.configure(cwd);
      }

      const protectPaths = searchServices.config?.reliability?.protectPaths ?? [];
      try {
        const batchRes = await init.value.mod.executeContentSearchBatch(
          {
            cwd,
            queries: params.queries,
            engine: params.engine,
            protectPaths
          },
          { signal }
        );
        if (ctx) {
          searchServices.trace.record(ctx, "content_search_batch", {
            kind: "tool",
            engine: batchRes.engine,
            ...batchRes.summary
          });
        }
        return {
          content: [{ type: "text", text: batchRes.text }],
          details: {
            ok: batchRes.ok,
            engine: batchRes.engine,
            summary: batchRes.summary,
            results: batchRes.results.map((r: any) => ({
              id: r.id,
              ok: r.ok,
              blocked: Boolean(r.blocked),
              cancelled: Boolean(r.cancelled),
              matchCount: r.matchCount,
              filesMatched: r.filesMatched,
              truncated: Boolean(r.truncated),
              ...(r.error ? { error: r.error } : {})
            }))
          }
        };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text", text: `Batch grep failed: ${msg}` }],
          details: { ok: false, error: msg },
          isError: true
        };
      }
    }
  });

  pi.on("session_shutdown", async () => {
    await schedulerService.dispose();
    await searchService.dispose();
  });
}
