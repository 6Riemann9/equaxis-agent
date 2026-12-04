import type { PreviewServerState } from "../../protocol.js";

/** 本地应用预览服务领域 RPC 方法列表 */
export const PREVIEW_RPC_METHODS = [
  "previewState",
  "previewStart",
  "previewStop",
  "previewOpenTarget"
] as const;

/** 预览服务领域 RPC 参数与返回类型契约 */
export interface PreviewRpcSchema {
  previewState: {
    params: { cwd: string };
    result: PreviewServerState;
  };
  previewStart: {
    params: { cwd: string; scriptName?: string };
    result: PreviewServerState;
  };
  previewStop: {
    params: { cwd: string };
    result: PreviewServerState;
  };
  previewOpenTarget: {
    params: { cwd: string; target: string };
    result: PreviewServerState;
  };
}
