import type { TaskBenchRequest, TaskBenchTarget, MultiModelCompareInput } from "../../shared/protocol.js";
import { assertOfflineModels } from "../model-endpoints.js";
import { runMultiModelCompare, type ModelCompareRunner } from "../model-eval-service.js";
import type { TaskBenchController } from "../task-bench.js";
import { readCurrentSettings, type SettingsOpsContext } from "./settings-ops.js";

function checkTargets(ctx: SettingsOpsContext, targets: TaskBenchTarget[]) {
  if (readCurrentSettings(ctx.settingsFile).system.networkProfile === "offline") {
    assertOfflineModels(targets, ctx.piAgentHomeDir);
  }
}

export function taskBench(ctx: SettingsOpsContext, jobs: TaskBenchController, params: TaskBenchRequest) {
  const cwd = ctx.workspaceAuth.assertAuthorizedWorkspace(params?.cwd);
  return jobs.dispatch({ ...params, cwd }, ctx.repoRoot, ctx.piAgentHomeDir, targets => checkTargets(ctx,targets));
}

export function modelsCompare(ctx: SettingsOpsContext, params: MultiModelCompareInput, modelRunner?: ModelCompareRunner) {
  const cwd = ctx.workspaceAuth.assertAuthorizedWorkspace(params?.cwd);
  checkTargets(ctx,params.targets);
  return runMultiModelCompare({ ...params, cwd }, { repoRoot:ctx.repoRoot, piAgentHomeDir:ctx.piAgentHomeDir, modelRunner });
}
