import type * as P from "../../shared/protocol.js";
import * as observabilityOps from "../observability-service.js";

export interface RuntimeObservabilityOpsContext {
  serviceContext: observabilityOps.ObservabilityServiceContext;
  scratchSessionsDir?: string;
  assertAuthorizedWorkspace: (cwd: string, label?: string) => string;
  listRegisteredProjects: () => Promise<P.RegisteredProjectItem[]>;
}

/** 聚合当前工作区（及可选全部已注册项目与 scratch-sessions）的可观测性 Traces */
export async function observabilityTracesListOperation(
  ctx: RuntimeObservabilityOpsContext,
  params: {
    cwd: string;
    limit?: number;
    includeArchives?: boolean;
    allProjects?: boolean;
  }
): Promise<P.ObservabilityTracesResult> {
  const primaryCwd = ctx.assertAuthorizedWorkspace(params.cwd);
  let extraCwds: Array<{ cwd: string; name?: string }> | undefined;
  if (params.allProjects) {
    const candidates: Array<{ cwd: string; name?: string }> = [];
    try {
      const projects = await ctx.listRegisteredProjects();
      for (const p of projects) {
        if (p.path && p.exists !== false) {
          candidates.push({ cwd: p.path, name: p.name });
        }
      }
    } catch {
      // catch-ok: 忽略项目列表读取异常，继续返回当前工作区与 scratch-sessions
    }
    if (ctx.scratchSessionsDir) {
      candidates.push({ cwd: ctx.scratchSessionsDir, name: "scratch-sessions" });
    }
    extraCwds = candidates;
  }
  return await observabilityOps.listObservabilityTraces(ctx.serviceContext, {
    ...params,
    cwd: primaryCwd,
    ...(extraCwds ? { extraCwds } : {})
  });
}

export async function observabilityTraceTranscriptOperation(
  ctx: RuntimeObservabilityOpsContext,
  params: P.TraceTranscriptInput
): Promise<P.TraceTranscriptResult> {
  return await observabilityOps.getTraceTranscript(ctx.serviceContext, {
    ...params,
    cwd: ctx.assertAuthorizedWorkspace(params.cwd)
  });
}

export async function observabilityTracePayloadsOperation(
  ctx: RuntimeObservabilityOpsContext,
  params: P.TraceLlmPayloadsInput
): Promise<P.TraceLlmPayloadsResult> {
  return await observabilityOps.getTraceLlmPayloads(ctx.serviceContext, {
    ...params,
    cwd: ctx.assertAuthorizedWorkspace(params.cwd)
  });
}

export async function observabilityTraceAnalyzeOperation(
  ctx: RuntimeObservabilityOpsContext,
  params: P.TraceAnalysisInput
): Promise<P.TraceAnalysisResult> {
  return await observabilityOps.analyzeObservabilityTrace(ctx.serviceContext, {
    ...params,
    cwd: ctx.assertAuthorizedWorkspace(params.cwd)
  });
}

export async function observabilityTraceReplayOperation(
  ctx: RuntimeObservabilityOpsContext,
  params: P.TraceReplayInput
): Promise<P.TraceReplayResult> {
  return await observabilityOps.replayTraceTask(ctx.serviceContext, {
    ...params,
    cwd: ctx.assertAuthorizedWorkspace(params.cwd)
  });
}

export async function observabilityRegressionSaveOperation(
  ctx: RuntimeObservabilityOpsContext,
  params: P.TraceRegressionSaveInput
): Promise<P.TraceRegressionCase[]> {
  return await observabilityOps.saveTraceRegressionCase(ctx.serviceContext, {
    ...params,
    cwd: ctx.assertAuthorizedWorkspace(params.cwd)
  });
}

export async function observabilityRegressionDeleteOperation(
  ctx: RuntimeObservabilityOpsContext,
  params: { cwd: string; id: string }
): Promise<P.TraceRegressionCase[]> {
  return await observabilityOps.deleteTraceRegressionCase(ctx.serviceContext, {
    ...params,
    cwd: ctx.assertAuthorizedWorkspace(params.cwd)
  });
}

export async function observabilityRegressionSnapshotGetOperation(
  ctx: RuntimeObservabilityOpsContext,
  params: { cwd: string; caseId: string }
): Promise<P.TraceRegressionSnapshot | null> {
  return await observabilityOps.getTraceRegressionSnapshot(ctx.serviceContext, {
    ...params,
    cwd: ctx.assertAuthorizedWorkspace(params.cwd)
  });
}

export async function observabilityOtlpConfigGetOperation(
  ctx: RuntimeObservabilityOpsContext,
  params: { cwd: string }
): Promise<P.OtlpConfigSnapshot> {
  return await observabilityOps.getOtlpConfigSnapshot(
    ctx.serviceContext,
    ctx.assertAuthorizedWorkspace(params.cwd)
  );
}

export async function observabilityOtlpConfigSaveOperation(
  ctx: RuntimeObservabilityOpsContext,
  params: P.OtlpConfigSaveInput
): Promise<P.OtlpConfigSnapshot> {
  return await observabilityOps.saveOtlpConfig(ctx.serviceContext, {
    ...params,
    cwd: ctx.assertAuthorizedWorkspace(params.cwd)
  });
}

export async function observabilityOtlpExportOperation(
  ctx: RuntimeObservabilityOpsContext,
  params: P.OtlpExportActionInput
): Promise<P.OtlpExportActionResult> {
  return await observabilityOps.exportOtlpTraces(ctx.serviceContext, {
    ...params,
    cwd: ctx.assertAuthorizedWorkspace(params.cwd)
  });
}
