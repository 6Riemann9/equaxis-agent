import type { TopNavMode } from "@shared/protocol";
import type { I18nKey } from "./i18n";

export type WorkspaceUiProfileKind = "code_repo" | "general_folder";

export interface ResolveWorkspaceUiProfileInput {
  /** 是否为 Git 仓库；`false` 明确判定为非 Git 通用目录，`null`/`undefined` 表示尚未探测完成 */
  isGitRepo?: boolean | null;
  /** 顶栏视图模式：`"code"` | `"chat"` */
  topMode?: TopNavMode | null;
}

export interface WorkspaceUiProfile {
  kind: WorkspaceUiProfileKind;
  showGitBranchControls: boolean;
  showDiffShortcut: boolean;
  preferredInspectorLabelKey: I18nKey;
}

/**
 * 纯函数解析工作区渐进式 UI 形态：
 * - 非 Git 通用目录（`isGitRepo === false`）归入 `general_folder`，隐藏 Git 分支与 Diff 顶栏噪音，
 *   保留清爽的文件浏览、产物视窗与预览入口；
 * - Chat 视图同样收敛 Git 专属控件，保持首分钟直觉体验；
 * - Code 视图下若 `gitStatus` 尚未返回（`null`/`undefined`），保守按 `code_repo` 处理避免首帧抖动。
 */
export function resolveWorkspaceUiProfile(
  input: ResolveWorkspaceUiProfileInput = {}
): WorkspaceUiProfile {
  const isGitRepo = input?.isGitRepo;
  const topMode = input?.topMode;
  const isChatMode = topMode === "chat";
  const isGeneralFolder = isGitRepo === false || (isGitRepo == null && isChatMode);
  const kind: WorkspaceUiProfileKind = isGeneralFolder ? "general_folder" : "code_repo";
  const showGitControls = kind === "code_repo" && !isChatMode;

  return {
    kind,
    showGitBranchControls: showGitControls,
    showDiffShortcut: showGitControls,
    preferredInspectorLabelKey:
      kind === "general_folder" || isChatMode
        ? "workspace.profile.inspectorArtifacts"
        : "workspace.profile.inspectorContext"
  };
}
