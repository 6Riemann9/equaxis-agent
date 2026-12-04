import type {
  ModelConnectionTestInput,
  ModelConnectionTestResult,
  ModelDescriptor,
  ModelProviderUpsertInput,
  ModelsConfigSnapshot,
  ModelSlotId
} from "../../protocol.js";

/** 模型列表、供应商与推理槽位配置领域 RPC 方法列表 */
export const MODELS_RPC_METHODS = [
  "modelsList",
  "modelsConfigGet",
  "modelsProviderUpsert",
  "modelsProviderDelete",
  "modelsSlotUpdate",
  "modelsProviderTest"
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
    params: {
      cwd: string;
      slotId: ModelSlotId;
      provider?: string;
      model?: string;
      clear?: boolean;
    };
    result: ModelsConfigSnapshot;
  };
  modelsProviderTest: {
    params: ModelConnectionTestInput;
    result: ModelConnectionTestResult;
  };
}
