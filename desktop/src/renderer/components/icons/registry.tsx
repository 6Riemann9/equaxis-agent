/** Equaxis 72 枚图标单一事实源注册表与统一 `<EqIcon />` 调用入口 */
import type React from "react";
import type { EquaxisIconProps } from "./IconBase";
import {
  EqChatIcon,
  EqCodeIcon,
  EqTasksIcon,
  EqObservabilityIcon,
  EqCustomizeIcon,
  EqSwarmIcon,
  EqSandboxIcon
} from "./navigation";
import {
  EqSettingsIcon,
  EqSunIcon,
  EqSparklesIcon,
  EqBellIcon,
  EqMicIcon,
  EqKeyboardIcon,
  EqMonitorIcon,
  EqCpuIcon,
  EqGaugeIcon,
  EqHistoryIcon,
  EqHardDriveIcon,
  EqDownloadIcon,
  EqGlobeIcon,
  EqBookOpenIcon,
  EqPlugIcon,
  EqPuzzleIcon,
  EqWorkflowIcon,
  EqServerIcon,
  EqSmartphoneIcon
} from "./settings";
import {
  EqTerminalIcon,
  EqPreviewIcon,
  EqMaximize2Icon,
  EqMinimize2Icon,
  EqSplitHorizontalIcon
} from "./workspace";
import {
  EqFilesIcon,
  EqNewProjectIcon,
  EqFolderMinusIcon,
  EqFolderOpenIcon,
  EqDiffIcon,
  EqFileCodeIcon,
  EqFileTextIcon,
  EqArchiveIcon
} from "./files";
import {
  EqForkIcon,
  EqGitBranchIcon,
  EqGitPullRequestIcon,
  EqGitMergeIcon
} from "./git";
import {
  EqEyeIcon,
  EqEyeOffIcon,
  EqLockIcon
} from "./visibility";
import {
  EqSearchIcon,
  EqCopyIcon,
  EqInfoIcon,
  EqPinIcon,
  EqPinOffIcon,
  EqPencilIcon,
  EqRotateCcwIcon,
  EqRefreshCwIcon,
  EqVolumeIcon,
  EqVolumeXIcon,
  EqSendIcon,
  EqCheckIcon,
  EqStopIcon,
  EqPlusIcon,
  EqXIcon,
  EqChevronDownIcon,
  EqChevronRightIcon,
  EqChevronUpIcon,
  EqPlayIcon,
  EqMicOffIcon,
  EqMoreHorizontalIcon,
  EqTrashIcon,
  EqZoomInIcon,
  EqZoomOutIcon,
  EqZoomResetIcon,
  EqExternalLinkIcon
} from "./actions";

export const EQUAXIS_ICON_MAP = {
  chat: EqChatIcon,
  code: EqCodeIcon,
  tasks: EqTasksIcon,
  observability: EqObservabilityIcon,
  customize: EqCustomizeIcon,
  files: EqFilesIcon,
  diff: EqDiffIcon,
  terminal: EqTerminalIcon,
  preview: EqPreviewIcon,
  swarm: EqSwarmIcon,
  sandbox: EqSandboxIcon,
  "new-project": EqNewProjectIcon,
  "folder-minus": EqFolderMinusIcon,
  settings: EqSettingsIcon,
  sun: EqSunIcon,
  sparkles: EqSparklesIcon,
  bell: EqBellIcon,
  mic: EqMicIcon,
  keyboard: EqKeyboardIcon,
  monitor: EqMonitorIcon,
  cpu: EqCpuIcon,
  gauge: EqGaugeIcon,
  history: EqHistoryIcon,
  "hard-drive": EqHardDriveIcon,
  download: EqDownloadIcon,
  search: EqSearchIcon,
  copy: EqCopyIcon,
  fork: EqForkIcon,
  info: EqInfoIcon,
  globe: EqGlobeIcon,
  "book-open": EqBookOpenIcon,
  plug: EqPlugIcon,
  puzzle: EqPuzzleIcon,
  workflow: EqWorkflowIcon,
  server: EqServerIcon,
  smartphone: EqSmartphoneIcon,
  pin: EqPinIcon,
  pencil: EqPencilIcon,
  "rotate-ccw": EqRotateCcwIcon,
  volume: EqVolumeIcon,
  send: EqSendIcon,
  check: EqCheckIcon,
  stop: EqStopIcon,
  plus: EqPlusIcon,
  x: EqXIcon,
  "chevron-down": EqChevronDownIcon,
  "chevron-right": EqChevronRightIcon,
  "chevron-up": EqChevronUpIcon,
  play: EqPlayIcon,
  "mic-off": EqMicOffIcon,
  "volume-x": EqVolumeXIcon,
  "more-horizontal": EqMoreHorizontalIcon,
  trash: EqTrashIcon,
  "zoom-in": EqZoomInIcon,
  "zoom-out": EqZoomOutIcon,
  "zoom-reset": EqZoomResetIcon,
  "refresh-cw": EqRefreshCwIcon,
  "folder-open": EqFolderOpenIcon,
  "external-link": EqExternalLinkIcon,
  "git-branch": EqGitBranchIcon,
  "file-code": EqFileCodeIcon,
  archive: EqArchiveIcon,
  "pin-off": EqPinOffIcon,
  "split-horizontal": EqSplitHorizontalIcon,
  "file-text": EqFileTextIcon,
  "maximize-2": EqMaximize2Icon,
  "minimize-2": EqMinimize2Icon,
  eye: EqEyeIcon,
  "eye-off": EqEyeOffIcon,
  lock: EqLockIcon,
  "git-pull-request": EqGitPullRequestIcon,
  "git-merge": EqGitMergeIcon
} as const;

export type EquaxisIconName = keyof typeof EQUAXIS_ICON_MAP;

export interface EqIconProps extends EquaxisIconProps {
  name: EquaxisIconName;
}

/** 统一图标入口：按 size 自动匹配光学档位与推荐字重，消除各处手写漂移 */
export const EqIcon: React.FC<EqIconProps> = ({ name, ...rest }) => {
  const Component = EQUAXIS_ICON_MAP[name];
  return <Component {...rest} />;
};

export interface EquaxisIconMeta {
  id: EquaxisIconName;
  name: string;
  label: string;
  category: "workspace" | "settings" | "action";
  keyline: string;
  /** 是否提供独立的 16×16 compact 像素对齐简化路径 */
  hasCompact: boolean;
  component: React.FC<EquaxisIconProps>;
}

/** 全部 72 枚图标单一事实源清单（Batch 1 28 + 2A 14 + 2B 14 + 3A 8 + 3B 8，供印张自检、图鉴与资产打包复用） */
export const EQUAXIS_ICON_LIST: readonly EquaxisIconMeta[] = [
  { id: "chat", name: "EqChatIcon", label: "对话", category: "workspace", keyline: "20×16", hasCompact: false, component: EqChatIcon },
  { id: "code", name: "EqCodeIcon", label: "代码", category: "workspace", keyline: "20×14", hasCompact: false, component: EqCodeIcon },
  { id: "tasks", name: "EqTasksIcon", label: "任务中心", category: "workspace", keyline: "18×18", hasCompact: true, component: EqTasksIcon },
  { id: "observability", name: "EqObservabilityIcon", label: "可观测性", category: "workspace", keyline: "20×16", hasCompact: false, component: EqObservabilityIcon },
  { id: "customize", name: "EqCustomizeIcon", label: "自定义", category: "workspace", keyline: "18×18", hasCompact: false, component: EqCustomizeIcon },
  { id: "files", name: "EqFilesIcon", label: "文件目录", category: "workspace", keyline: "20×16", hasCompact: false, component: EqFilesIcon },
  { id: "diff", name: "EqDiffIcon", label: "代码变更", category: "workspace", keyline: "16×20", hasCompact: true, component: EqDiffIcon },
  { id: "terminal", name: "EqTerminalIcon", label: "终端面板", category: "workspace", keyline: "20×16", hasCompact: true, component: EqTerminalIcon },
  { id: "preview", name: "EqPreviewIcon", label: "应用预览", category: "workspace", keyline: "20×16", hasCompact: true, component: EqPreviewIcon },
  { id: "swarm", name: "EqSwarmIcon", label: "蜂群协作", category: "workspace", keyline: "16×16", hasCompact: true, component: EqSwarmIcon },
  { id: "sandbox", name: "EqSandboxIcon", label: "沙箱安全", category: "workspace", keyline: "16×20", hasCompact: false, component: EqSandboxIcon },
  { id: "new-project", name: "EqNewProjectIcon", label: "新建项目", category: "workspace", keyline: "20×16", hasCompact: false, component: EqNewProjectIcon },
  { id: "folder-minus", name: "EqFolderMinusIcon", label: "移除项目", category: "workspace", keyline: "20×16", hasCompact: false, component: EqFolderMinusIcon },
  { id: "settings", name: "EqSettingsIcon", label: "通用设置", category: "settings", keyline: "Ø19", hasCompact: false, component: EqSettingsIcon },
  { id: "sun", name: "EqSunIcon", label: "外观主题", category: "settings", keyline: "Ø20", hasCompact: false, component: EqSunIcon },
  { id: "sparkles", name: "EqSparklesIcon", label: "灵韵 AI", category: "settings", keyline: "18×18", hasCompact: false, component: EqSparklesIcon },
  { id: "bell", name: "EqBellIcon", label: "消息通知", category: "settings", keyline: "16×20", hasCompact: false, component: EqBellIcon },
  { id: "mic", name: "EqMicIcon", label: "语音输入", category: "settings", keyline: "16×20", hasCompact: false, component: EqMicIcon },
  { id: "keyboard", name: "EqKeyboardIcon", label: "快捷键", category: "settings", keyline: "20×14", hasCompact: true, component: EqKeyboardIcon },
  { id: "monitor", name: "EqMonitorIcon", label: "显示窗口", category: "settings", keyline: "20×16", hasCompact: false, component: EqMonitorIcon },
  { id: "cpu", name: "EqCpuIcon", label: "模型算力", category: "settings", keyline: "18×18", hasCompact: true, component: EqCpuIcon },
  { id: "gauge", name: "EqGaugeIcon", label: "用量配额", category: "settings", keyline: "Ø20", hasCompact: false, component: EqGaugeIcon },
  { id: "history", name: "EqHistoryIcon", label: "历史回溯", category: "settings", keyline: "Ø20", hasCompact: true, component: EqHistoryIcon },
  { id: "hard-drive", name: "EqHardDriveIcon", label: "本地存储", category: "settings", keyline: "20×16", hasCompact: true, component: EqHardDriveIcon },
  { id: "download", name: "EqDownloadIcon", label: "下载更新", category: "settings", keyline: "18×18", hasCompact: false, component: EqDownloadIcon },
  { id: "search", name: "EqSearchIcon", label: "全局搜索", category: "action", keyline: "Ø20", hasCompact: false, component: EqSearchIcon },
  { id: "copy", name: "EqCopyIcon", label: "复制内容", category: "action", keyline: "18×18", hasCompact: false, component: EqCopyIcon },
  { id: "fork", name: "EqForkIcon", label: "分支对话", category: "action", keyline: "18×18", hasCompact: false, component: EqForkIcon },
  { id: "info", name: "EqInfoIcon", label: "元信息", category: "action", keyline: "Ø18", hasCompact: false, component: EqInfoIcon },
  { id: "globe", name: "EqGlobeIcon", label: "浏览器", category: "settings", keyline: "Ø18", hasCompact: false, component: EqGlobeIcon },
  { id: "book-open", name: "EqBookOpenIcon", label: "技能文档", category: "settings", keyline: "20×16", hasCompact: false, component: EqBookOpenIcon },
  { id: "plug", name: "EqPlugIcon", label: "连接器", category: "settings", keyline: "16×20", hasCompact: false, component: EqPlugIcon },
  { id: "puzzle", name: "EqPuzzleIcon", label: "插件扩展", category: "settings", keyline: "16×16", hasCompact: true, component: EqPuzzleIcon },
  { id: "workflow", name: "EqWorkflowIcon", label: "钩子流程", category: "settings", keyline: "18×18", hasCompact: false, component: EqWorkflowIcon },
  { id: "server", name: "EqServerIcon", label: "远程服务", category: "settings", keyline: "18×18", hasCompact: true, component: EqServerIcon },
  { id: "smartphone", name: "EqSmartphoneIcon", label: "远程控制", category: "settings", keyline: "12×20", hasCompact: false, component: EqSmartphoneIcon },
  { id: "pin", name: "EqPinIcon", label: "置顶消息", category: "action", keyline: "14×18", hasCompact: false, component: EqPinIcon },
  { id: "pencil", name: "EqPencilIcon", label: "编辑内容", category: "action", keyline: "16×16", hasCompact: false, component: EqPencilIcon },
  { id: "rotate-ccw", name: "EqRotateCcwIcon", label: "重试回退", category: "action", keyline: "Ø20", hasCompact: true, component: EqRotateCcwIcon },
  { id: "volume", name: "EqVolumeIcon", label: "语音朗读", category: "action", keyline: "16×14", hasCompact: true, component: EqVolumeIcon },
  { id: "send", name: "EqSendIcon", label: "发送消息", category: "action", keyline: "17×17", hasCompact: false, component: EqSendIcon },
  { id: "check", name: "EqCheckIcon", label: "完成确认", category: "action", keyline: "16×12", hasCompact: false, component: EqCheckIcon },
  { id: "stop", name: "EqStopIcon", label: "停止操作", category: "action", keyline: "14×14", hasCompact: false, component: EqStopIcon },
  { id: "plus", name: "EqPlusIcon", label: "新建添加", category: "action", keyline: "16×16", hasCompact: false, component: EqPlusIcon },
  { id: "x", name: "EqXIcon", label: "关闭取消", category: "action", keyline: "12×12", hasCompact: false, component: EqXIcon },
  { id: "chevron-down", name: "EqChevronDownIcon", label: "向下展开", category: "action", keyline: "13×6.5", hasCompact: false, component: EqChevronDownIcon },
  { id: "chevron-right", name: "EqChevronRightIcon", label: "向右展开", category: "action", keyline: "6.5×13", hasCompact: false, component: EqChevronRightIcon },
  { id: "chevron-up", name: "EqChevronUpIcon", label: "向上收起", category: "action", keyline: "13×6.5", hasCompact: false, component: EqChevronUpIcon },
  { id: "play", name: "EqPlayIcon", label: "运行播放", category: "action", keyline: "13×15", hasCompact: false, component: EqPlayIcon },
  { id: "mic-off", name: "EqMicOffIcon", label: "关闭麦克风", category: "action", keyline: "16×20", hasCompact: true, component: EqMicOffIcon },
  { id: "volume-x", name: "EqVolumeXIcon", label: "静音关闭", category: "action", keyline: "18×14", hasCompact: true, component: EqVolumeXIcon },
  { id: "more-horizontal", name: "EqMoreHorizontalIcon", label: "更多操作", category: "action", keyline: "17×3", hasCompact: false, component: EqMoreHorizontalIcon },
  { id: "trash", name: "EqTrashIcon", label: "删除", category: "action", keyline: "17×18", hasCompact: true, component: EqTrashIcon },
  { id: "zoom-in", name: "EqZoomInIcon", label: "放大", category: "action", keyline: "Ø20", hasCompact: true, component: EqZoomInIcon },
  { id: "zoom-out", name: "EqZoomOutIcon", label: "缩小", category: "action", keyline: "Ø20", hasCompact: true, component: EqZoomOutIcon },
  { id: "zoom-reset", name: "EqZoomResetIcon", label: "重置缩放", category: "action", keyline: "Ø20", hasCompact: true, component: EqZoomResetIcon },
  { id: "refresh-cw", name: "EqRefreshCwIcon", label: "刷新同步", category: "action", keyline: "Ø20", hasCompact: true, component: EqRefreshCwIcon },
  { id: "folder-open", name: "EqFolderOpenIcon", label: "打开目录", category: "workspace", keyline: "20×16", hasCompact: true, component: EqFolderOpenIcon },
  { id: "external-link", name: "EqExternalLinkIcon", label: "外部打开", category: "action", keyline: "18×18", hasCompact: true, component: EqExternalLinkIcon },
  { id: "git-branch", name: "EqGitBranchIcon", label: "代码分支", category: "workspace", keyline: "16×18", hasCompact: true, component: EqGitBranchIcon },
  { id: "file-code", name: "EqFileCodeIcon", label: "代码文件", category: "workspace", keyline: "16×20", hasCompact: true, component: EqFileCodeIcon },
  { id: "archive", name: "EqArchiveIcon", label: "归档", category: "action", keyline: "20×16", hasCompact: true, component: EqArchiveIcon },
  { id: "pin-off", name: "EqPinOffIcon", label: "取消置顶", category: "action", keyline: "14×18", hasCompact: true, component: EqPinOffIcon },
  { id: "split-horizontal", name: "EqSplitHorizontalIcon", label: "左右分屏", category: "workspace", keyline: "18×18", hasCompact: true, component: EqSplitHorizontalIcon },
  { id: "file-text", name: "EqFileTextIcon", label: "文本文档", category: "workspace", keyline: "16×20", hasCompact: true, component: EqFileTextIcon },
  { id: "maximize-2", name: "EqMaximize2Icon", label: "最大化", category: "action", keyline: "16×16", hasCompact: true, component: EqMaximize2Icon },
  { id: "minimize-2", name: "EqMinimize2Icon", label: "还原窗口", category: "action", keyline: "16×16", hasCompact: true, component: EqMinimize2Icon },
  { id: "eye", name: "EqEyeIcon", label: "显示查看", category: "action", keyline: "20×14", hasCompact: true, component: EqEyeIcon },
  { id: "eye-off", name: "EqEyeOffIcon", label: "隐藏内容", category: "action", keyline: "20×18", hasCompact: true, component: EqEyeOffIcon },
  { id: "lock", name: "EqLockIcon", label: "锁定只读", category: "action", keyline: "16×18", hasCompact: true, component: EqLockIcon },
  { id: "git-pull-request", name: "EqGitPullRequestIcon", label: "拉取请求", category: "workspace", keyline: "16×18", hasCompact: true, component: EqGitPullRequestIcon },
  { id: "git-merge", name: "EqGitMergeIcon", label: "合并分支", category: "workspace", keyline: "16×18", hasCompact: true, component: EqGitMergeIcon }
] as const;
