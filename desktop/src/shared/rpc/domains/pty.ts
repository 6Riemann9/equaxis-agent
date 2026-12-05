import type { PtySpawnResult } from "../../protocol.js";

/** 内置终端 PTY 生命周期领域 RPC 方法列表 */
export const PTY_RPC_METHODS = [
  "ptySpawn",
  "ptyWrite",
  "ptyResize",
  "ptyKill"
] as const;

/** PTY 领域 RPC 参数与返回类型契约 */
export interface PtyRpcSchema {
  ptySpawn: {
    params: {
      cwd: string;
      cols: number;
      rows: number;
      /** 可选 Shell 路径或别名（`"pwsh"` / `"powershell"` / `"cmd"` / `"git-bash"`） */
      shell?: string;
    };
    result: PtySpawnResult;
  };
  ptyWrite: {
    params: { id: string; dataBase64: string };
    result: void;
  };
  ptyResize: {
    params: { id: string; cols: number; rows: number };
    result: void;
  };
  ptyKill: {
    params: { id: string };
    result: void;
  };
}
