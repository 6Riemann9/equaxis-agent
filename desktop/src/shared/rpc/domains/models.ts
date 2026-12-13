import type {
  EvalBenchSnapshotResult,
  TaskBenchRequest,
  TaskBenchSnapshot,
  ModelConnectionTestInput,
  ModelConnectionTestResult,
  ModelDescriptor,
  ModelProviderUpsertInput,
  ModelsConfigSnapshot,
  ModelSlotUpdateInput,
  ModelAssignment,
  MultiModelCompareInput,
  MultiModelCompareResult
} from "../../protocol.js";

/** 模型列表、供应商、槽位配置与多模型评测领域 RPC 方法列表 */
export const MODELS_RPC_METHODS = [
  "modelsList",
  "modelsConfigGet",
  "modelsProviderUpsert",
  "modelsProviderDelete",
  "modelsSlotUpdate",
  "modelsProviderTest",
  "modelsCompare",
  "taskBench",
  "evalBenchSnapshot"
] as const;

/** 模型管理领域 RPC 参数与返回类型契约 */
export interface ModelsRpcSchema {
  modelsList: {
    params: void;
    result: ModelDescriptor[];
  };
  modelsConfigGet: {
    params: { cwd: string };
    result: ModelsConfigSnapshot;
  };
  modelsProviderUpsert: {
    params: {
      cwd: string;
      provider: ModelProviderUpsertInput;
    };
    result: ModelsConfigSnapshot;
  };
  modelsProviderDelete: {
    params: {
      cwd: string;
      providerId: string;
    };
    result: ModelsConfigSnapshot;
  };
  modelsSlotUpdate: {
    params: ModelSlotUpdateInput & {
      cwd: string;
      preset?: ModelAssignment[];
    };
    result: ModelsConfigSnapshot;
  };
  modelsProviderTest: {
    params: ModelConnectionTestInput;
    result: ModelConnectionTestResult;
  };
  modelsCompare: {
    params: MultiModelCompareInput;
    result: MultiModelCompareResult;
  };
  evalBenchSnapshot: {
    params?: { cwd?: string; runLive?: boolean };
    result: EvalBenchSnapshotResult;
  };
  taskBench: { params: TaskBenchRequest; result: TaskBenchSnapshot | null };
}
