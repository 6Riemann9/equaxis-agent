import type {
  FileReadResult,
  FileSearchResult,
  FileTreeNode,
  FileWriteResult
} from "../../protocol.js";

/** 工作区文件系统领域 RPC 方法列表 */
export const FS_RPC_METHODS = [
  "fsTree",
  "fsSearch",
  "fsRead",
  "fsWrite",
  "fsAuthorizeReadOnly"
] as const;

/** 文件系统领域 RPC 参数与返回类型契约 */
export interface FsRpcSchema {
  fsTree: {
    params: { root: string; relPath?: string; depth?: number; includeAll?: boolean };
    result: FileTreeNode[];
  };
  fsSearch: {
    params: { root: string; query: string; limit?: number };
    result: FileSearchResult;
  };
  fsRead: {
    params: { root: string; relPath: string; absPath?: string; maxBytes?: number };
    result: FileReadResult;
  };
  fsWrite: {
    params: { root: string; relPath: string; content: string; expectedHash?: string };
    result: FileWriteResult;
  };
  fsAuthorizeReadOnly: {
    params: { targetPath: string };
    result: { ok: boolean; authorizedPath: string | null };
  };
}
