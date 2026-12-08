import type { ApprovalItem, ChatMessage } from "@shared/protocol";
import type { DesktopStoreState } from "./types";

/**
 * 切换不同项目工作区时立即清理的旧工作区瞬态缓存，防止上一个项目的编辑草稿、Git 差异、文件树与审批残留到新项目。
 */
export function emptyWorkspaceScopedCaches(): Partial<DesktopStoreState> {
  return {
    previewFile: null,
    activeEditorPath: null,
    editorDrafts: {},
    editorDirty: {},
    editorLoadError: null,
    previewState: null,
    activePreviewMcpApp: null,
    gitDiff: null,
    gitStatus: null,
    worktrees: [],
    fileTree: [],
    approvals: [],
    sessionApprovalRules: [],
    reviewComments: [],
    swarmsById: {},
    activeSwarmId: null,
    selectedWorkerDiff: null,
    swarmError: null
  };
}

/**
 * 向消息列表追加去重的系统错误/提示条目：若 4 秒内已存在完全相同的系统文案则不重复堆叠。
 */
export function appendDeduplicatedSystemMessage(
  prevMessages: readonly ChatMessage[],
  message: ChatMessage,
  windowMs = 4_000
): ChatMessage[] {
  const trimmed = message.text.trim();
  if (trimmed) {
    for (let i = prevMessages.length - 1; i >= 0; i -= 1) {
      const candidate = prevMessages[i];
      if (message.timestamp - candidate.timestamp > windowMs) break;
      if (candidate.role === "system" && candidate.text.trim() === trimmed) {
        return [...prevMessages];
      }
    }
  }
  return [...prevMessages, message];
}

/**
 * 根据审批条目所属 sessionId 过滤仅属于当前活跃会话或全局未绑定会话的审批条。
 */
export function filterApprovalsForSession(
  approvals: readonly ApprovalItem[],
  activeSessionId: string | null,
  approvalSessionMap?: ReadonlyMap<string, string>
): ApprovalItem[] {
  if (!activeSessionId) return [];
  return approvals.filter((item) => {
    const owner =
      (item as { sessionId?: string }).sessionId ?? approvalSessionMap?.get(item.id);
    return !owner || owner === activeSessionId;
  });
}
