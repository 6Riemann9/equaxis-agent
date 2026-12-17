import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowLeft,
  Check,
  Eye,
  FileDiff,
  FolderOpen,
  FolderTree,
  GitBranch,
  History,
  Loader2,
  Menu,
  PanelLeftOpen,
  RefreshCw,
  Send,
  ShieldAlert,
  ShieldCheck,
  Square,
  X,
  Zap
} from "lucide-react";
import {
  PERMISSION_MODES,
  type ApprovalDecision,
  type ApprovalItem,
  type PaNodeApprovalSnapshot,
  type PermissionMode
} from "@shared/protocol";
import { selectByLocale, useT } from "../../lib/i18n";
import { isImeComposingKeyEvent } from "../../lib/useImeSafeEnter";
import { makePaDiffKey, makePaThreadKey } from "../../store/slices/pa-remote-runtime";
import { normalizeClientPath } from "../../store/slices/types";
import { getTranscriptWidthClass, useDesktopStore } from "../../store/useDesktopStore";
import { ChatMarkdownContent } from "../ChatMarkdownContent";
import { EquaxisMark } from "../EquaxisMark";
import { AskUserPromptCard } from "../chat/AskUserPromptCard";
import {
  CopyMessageButton,
  SharedThinkingFold,
  SharedToolCard
} from "../chat/ChatMessageShared";
import { UserMessageContent } from "../chat/UserMessageContent";
import { EquaxisSelect } from "../ui/EquaxisSelect";
import { RemoteFilesDrawer } from "./RemoteFilesDrawer";

function extractBasename(rawPath: string): string {
  const clean = rawPath.trim().replace(/[\\/]+$/, "");
  if (!clean) return "";
  const parts = clean.split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] ?? clean;
}

function formatMessageTime(ts: number): string {
  if (!ts) return "";
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function toApprovalItem(item: PaNodeApprovalSnapshot): ApprovalItem {
  return {
    id: item.id,
    sessionId: item.sessionId,
    cwd: item.cwd,
    toolName: item.toolName,
    risk: item.risk,
    summary: item.summary,
    createdAt: item.createdAt,
    status: "pending",
    ...(item.interactionKind ? { interactionKind: item.interactionKind } : {}),
    ...(item.dialogMethod ? { dialogMethod: item.dialogMethod } : {}),
    ...(item.options ? { options: item.options } : {}),
    ...(item.placeholder ? { placeholder: item.placeholder } : {}),
    ...(item.reason ? { reason: item.reason } : {}),
    ...(item.timeoutMs !== undefined ? { timeoutMs: item.timeoutMs } : {})
  };
}

export interface RemoteNodeWorkspaceProps {
  webMode?: boolean;
  onOpenSidebar?: () => void;
  sidebarCollapsed?: boolean;
  onExpandSidebar?: () => void;
}

/** 远程计算机多机遥控工作台：复刻本地对话线程质感，集成热池指示、内联审批与 Git Diff 审查抽屉 */
export const RemoteNodeWorkspace: React.FC<RemoteNodeWorkspaceProps> = ({
  webMode = false,
  onOpenSidebar,
  sidebarCollapsed = false,
  onExpandSidebar
}) => {
  const locale = useDesktopStore((s) => s.locale);
  const settings = useDesktopStore((s) => s.settings);
  const verbosity = useDesktopStore((s) => s.verbosity);
  const paState = useDesktopStore((s) => s.paState);
  const paError = useDesktopStore((s) => s.paError);
  const paActiveNodeId = useDesktopStore((s) => s.paActiveNodeId);
  const paSelectedProjectByNode = useDesktopStore((s) => s.paSelectedProjectByNode);
  const paActiveSessionByNode = useDesktopStore((s) => s.paActiveSessionByNode);
  const paThreadsByKey = useDesktopStore((s) => s.paThreadsByKey);
  const paModelsByNode = useDesktopStore((s) => s.paModelsByNode);
  const paSelectedModelByNode = useDesktopStore((s) => s.paSelectedModelByNode);
  const paPermissionModeByNode = useDesktopStore((s) => s.paPermissionModeByNode);
  const paThinkingLevelByNode = useDesktopStore((s) => s.paThinkingLevelByNode);
  const paLiveApprovalsByNode = useDesktopStore((s) => s.paLiveApprovalsByNode);
  const paResolvingApprovalIds = useDesktopStore((s) => s.paResolvingApprovalIds);
  const paRecentlyResolvedApprovals = useDesktopStore((s) => s.paRecentlyResolvedApprovals);
  const paDiffOpen = useDesktopStore((s) => s.paDiffOpen);
  const paDiffByKey = useDesktopStore((s) => s.paDiffByKey);
  const paFilesOpen = useDesktopStore((s) => s.paFilesOpen);
  const paDraftByKey = useDesktopStore((s) => s.paDraftByKey);

  const paSelectNode = useDesktopStore((s) => s.paSelectNode);
  const paSelectRemoteProject = useDesktopStore((s) => s.paSelectRemoteProject);
  const paLoadRemoteHistory = useDesktopStore((s) => s.paLoadRemoteHistory);
  const paDispatchRemotePrompt = useDesktopStore((s) => s.paDispatchRemotePrompt);
  const paAbortRemoteSession = useDesktopStore((s) => s.paAbortRemoteSession);
  const paSetRemoteControl = useDesktopStore((s) => s.paSetRemoteControl);
  const paSetRemoteDraftModel = useDesktopStore((s) => s.paSetRemoteDraftModel);
  const paSetRemoteDraftPermissionMode = useDesktopStore((s) => s.paSetRemoteDraftPermissionMode);
  const paSetRemoteDraftThinkingLevel = useDesktopStore((s) => s.paSetRemoteDraftThinkingLevel);
  const paSetRemoteDraftText = useDesktopStore((s) => s.paSetRemoteDraftText);
  const paResolveRemoteApproval = useDesktopStore((s) => s.paResolveRemoteApproval);
  const paSetDiffOpen = useDesktopStore((s) => s.paSetDiffOpen);
  const paLoadRemoteDiff = useDesktopStore((s) => s.paLoadRemoteDiff);
  const paLoadRemoteDiffFile = useDesktopStore((s) => s.paLoadRemoteDiffFile);
  const paSetFilesOpen = useDesktopStore((s) => s.paSetFilesOpen);
  const paLoadRemoteFiles = useDesktopStore((s) => s.paLoadRemoteFiles);
  const paOpenRemoteFile = useDesktopStore((s) => s.paOpenRemoteFile);
  const paClearError = useDesktopStore((s) => s.paClearError);

  const t = useT(locale);
  const widthClass = getTranscriptWidthClass(settings.code.transcriptWidth);
  const defaultView = settings.code.defaultTranscriptView ?? "normal";

  const nodeId = paActiveNodeId;
  const activeNode = paState?.fleet.nodes.find((n) => n.nodeId === nodeId) ?? null;
  const projects = useMemo(() => activeNode?.projects ?? [], [activeNode?.projects]);
  const activeCwd = paSelectedProjectByNode[nodeId] ?? projects[0]?.path ?? "";
  const activeSession = paActiveSessionByNode[nodeId] ?? null;
  const activeSessionId = activeSession?.sessionId ?? "";
  const activeSessionFile = activeSession?.sessionFile ?? "";
  const threadKey = activeSessionId ? makePaThreadKey(nodeId, activeSessionId) : "";
  const thread = threadKey ? paThreadsByKey[threadKey] ?? null : null;

  const draftKey = makePaThreadKey(nodeId, activeSessionId || "__new__");
  const draftText = paDraftByKey[draftKey] ?? "";

  const isOnline = Boolean(activeNode?.online);
  const sessionSnap = activeNode?.sessions.find((s) => s.sessionId === activeSessionId);
  const isRunning = Boolean(thread?.isRunning || sessionSnap?.isRunning);

  const warmPool = activeNode?.warmPool;
  const warmMatchesCwd = Boolean(
    warmPool?.ready &&
      (!warmPool.cwd || !activeCwd || normalizeClientPath(warmPool.cwd) === normalizeClientPath(activeCwd))
  );

  const permissionMode =
    (activeSessionId ? thread?.permissionMode : undefined) ??
    paPermissionModeByNode[nodeId] ??
    "default";

  const modelsCache = paModelsByNode[nodeId];
  const modelsList = useMemo(() => modelsCache?.models ?? [], [modelsCache?.models]);
  const selectedModel = paSelectedModelByNode[nodeId] ?? null;
  const selectedModelKey = selectedModel ? `${selectedModel.provider}::${selectedModel.modelId}` : "";
  const matchedModelDesc = modelsList.find(
    (m) => m.provider === selectedModel?.provider && m.id === selectedModel?.modelId
  );
  const thinkingLevel =
    (activeSessionId ? thread?.thinkingLevel : undefined) ??
    paThinkingLevelByNode[nodeId] ??
    "medium";

  const diffKey = makePaDiffKey(nodeId, activeCwd);
  const diffState = paDiffByKey[diffKey] ?? null;
  const diffFiles = diffState?.overview?.files ?? [];
  const selectedDiffFile = diffState?.selectedFile ?? diffFiles[0]?.path ?? null;
  const selectedPatch = selectedDiffFile ? diffState?.patches[selectedDiffFile] ?? null : null;

  const [expandedApprovalIds, setExpandedApprovalIds] = useState<Record<string, boolean>>({});
  const [offlineNotice, setOfflineNotice] = useState(false);
  const [sending, setSending] = useState(false);

  const scrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const followBottomRef = useRef(true);
  const prevScrollHeightRef = useRef<number | null>(null);

  // 合并节点快照待审批与实时事件推送审批，过滤刚处理完的防抖窗口条目
  const visibleApprovals = useMemo(() => {
    if (!isOnline) return [];
    const nowMs = Date.now();
    const map = new Map<string, PaNodeApprovalSnapshot>();
    const addIfVisible = (item: PaNodeApprovalSnapshot) => {
      const resolvedAt = paRecentlyResolvedApprovals[item.id];
      if (resolvedAt && nowMs - resolvedAt <= 6_000) return;
      if (!map.has(item.id)) map.set(item.id, item);
    };
    for (const item of activeNode?.pendingApprovals ?? []) addIfVisible(item);
    for (const item of Object.values(paLiveApprovalsByNode[nodeId] ?? {})) addIfVisible(item);

    const all = [...map.values()];
    if (!activeSessionId) return all;
    const forActive = all.filter((a) => !a.sessionId || a.sessionId === activeSessionId);
    return forActive.length > 0 ? forActive : all;
  }, [
    isOnline,
    activeNode?.pendingApprovals,
    paLiveApprovalsByNode,
    paRecentlyResolvedApprovals,
    nodeId,
    activeSessionId
  ]);

  // 自动滚到底部或加载更早消息后保持视觉锚定
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (prevScrollHeightRef.current !== null && !thread?.loadingOlder) {
      const delta = el.scrollHeight - prevScrollHeightRef.current;
      el.scrollTop = Math.max(0, el.scrollTop + delta);
      prevScrollHeightRef.current = null;
      return;
    }
    if (followBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [thread?.messages, thread?.loadingOlder, activeSessionId]);

  useEffect(() => {
    followBottomRef.current = true;
    prevScrollHeightRef.current = null;
  }, [nodeId, activeSessionId]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    followBottomRef.current = dist < 48;
  };

  const handleLoadOlder = () => {
    if (!thread || !thread.hasMore || thread.loadingOlder || !thread.sessionFile) return;
    prevScrollHeightRef.current = scrollRef.current?.scrollHeight ?? null;
    void paLoadRemoteHistory(nodeId, {
      sessionId: thread.sessionId,
      sessionFile: thread.sessionFile,
      older: true
    });
  };

  const handleSubmit = useCallback(async () => {
    const text = draftText.trim();
    if (!text || sending) return;
    setSending(true);
    setOfflineNotice(false);
    followBottomRef.current = true;
    try {
      const ok = await paDispatchRemotePrompt({
        nodeId,
        prompt: text,
        cwd: activeCwd || undefined,
        sessionId: activeSessionId || undefined,
        sessionFile: activeSessionFile || undefined,
        ...(isRunning ? { streamingBehavior: "steer" } : {})
      });
      if (ok && !isOnline) {
        setOfflineNotice(true);
      }
      if (textareaRef.current) {
        textareaRef.current.style.height = "auto";
      }
    } finally {
      setSending(false);
    }
  }, [
    draftText,
    sending,
    paDispatchRemotePrompt,
    nodeId,
    activeCwd,
    activeSessionId,
    activeSessionFile,
    isRunning,
    isOnline
  ]);

  const handleToggleDiffDrawer = () => {
    const next = !paDiffOpen;
    paSetDiffOpen(next);
    if (next && isOnline) {
      void paLoadRemoteDiff(nodeId, activeCwd || undefined);
    }
  };

  const handleToggleFilesDrawer = () => {
    const next = !paFilesOpen;
    paSetFilesOpen(next);
    if (next && isOnline) {
      void paLoadRemoteFiles(nodeId, activeCwd || undefined);
    }
  };

  const handleModeChange = (nextMode: string) => {
    if (activeSessionId && isOnline) {
      void paSetRemoteControl({
        nodeId,
        sessionId: activeSessionId,
        action: "set_mode",
        permissionMode: nextMode as PermissionMode
      });
    } else {
      paSetRemoteDraftPermissionMode(nodeId, nextMode);
    }
  };

  const handleModelChange = (nextKey: string) => {
    if (!nextKey || nextKey === "__default__") {
      paSetRemoteDraftModel(nodeId, null);
      return;
    }
    const idx = nextKey.indexOf("::");
    if (idx <= 0) return;
    const provider = nextKey.slice(0, idx);
    const modelId = nextKey.slice(idx + 2);
    if (activeSessionId && isOnline) {
      void paSetRemoteControl({
        nodeId,
        sessionId: activeSessionId,
        action: "set_model",
        provider,
        modelId
      });
    } else {
      paSetRemoteDraftModel(nodeId, { provider, modelId });
    }
  };

  const handleThinkingChange = (nextLevel: string) => {
    if (activeSessionId && isOnline) {
      void paSetRemoteControl({
        nodeId,
        sessionId: activeSessionId,
        action: "set_thinking",
        thinkingLevel: nextLevel
      });
    } else {
      paSetRemoteDraftThinkingLevel(nodeId, nextLevel);
    }
  };

  const handleResolveApproval = async (
    approvalId: string,
    decision: ApprovalDecision,
    responseValue?: string,
    itemSessionId?: string
  ) => {
    await paResolveRemoteApproval({
      nodeId,
      sessionId: itemSessionId || activeSessionId || "__node__",
      approvalId,
      decision,
      ...(responseValue !== undefined ? { responseValue } : {})
    });
  };

  const projectOptions = useMemo(
    () =>
      projects.map((p) => ({
        value: p.path,
        label: p.name || extractBasename(p.path) || p.path,
        description: p.path
      })),
    [projects]
  );

  const modeOptions = useMemo(
    () =>
      PERMISSION_MODES.map((m) => ({
        value: m.id,
        label: selectByLocale(locale, m.labelZh, m.label)
      })),
    [locale]
  );

  const modelOptions = useMemo(
    () => [
      { value: "__default__", label: t("pa.workspace.modelDefault") },
      ...modelsList.map((m) => ({
        value: `${m.provider}::${m.id}`,
        label: m.name || m.id,
        description: m.provider
      }))
    ],
    [modelsList, t]
  );

  const thinkingOptions = useMemo(() => {
    const levels = matchedModelDesc?.thinkingLevels?.length
      ? matchedModelDesc.thinkingLevels
      : ["off", "minimal", "low", "medium", "high"];
    return levels.map((lv) => ({ value: lv, label: lv }));
  }, [matchedModelDesc]);

  const messages = thread?.messages ?? [];
  const showWelcome = !activeSessionId && messages.length === 0 && !thread?.loadingHistory;

  const starters = useMemo(
    () => [
      { title: t("pa.workspace.starter1Title"), prompt: t("pa.workspace.starter1Prompt") },
      { title: t("pa.workspace.starter2Title"), prompt: t("pa.workspace.starter2Prompt") },
      { title: t("pa.workspace.starter3Title"), prompt: t("pa.workspace.starter3Prompt") }
    ],
    [t]
  );

  return (
    <div
      data-testid="remote-node-workspace"
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)]"
    >
      {/* 顶部控制栏：节点身份 / 项目 / 热池状态 / Diff 抽屉开关 / 切回本机 */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-chrome)]/80 px-3 py-2 sm:px-4">
        <div className="flex min-w-0 flex-1 items-center gap-2 sm:gap-2.5">
          {webMode && onOpenSidebar && (
            <button
              type="button"
              data-testid="web-open-sidebar-btn"
              aria-label={selectByLocale(locale, "打开设备与会话侧栏", "Open devices and sessions sidebar")}
              onClick={onOpenSidebar}
              className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] lg:hidden"
            >
              <Menu className="h-4 w-4" />
            </button>
          )}
          {webMode && sidebarCollapsed && onExpandSidebar && (
            <button
              type="button"
              data-testid="web-expand-sidebar-btn"
              aria-label={selectByLocale(locale, "展开侧边栏", "Expand sidebar")}
              title={selectByLocale(locale, "展开侧边栏 (Ctrl+B)", "Expand sidebar (Ctrl+B)")}
              onClick={onExpandSidebar}
              className="hidden h-7 w-7 shrink-0 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] lg:inline-flex"
            >
              <PanelLeftOpen className="h-3.5 w-3.5" />
            </button>
          )}
          <div className="flex min-w-0 items-center gap-1.5 sm:gap-2">
            <EquaxisMark
              className="h-5 w-5 shrink-0"
              thinking={isRunning || Boolean(warmPool?.warming)}
            />
            <span className="truncate text-[13.5px] font-semibold text-[var(--text-primary)]">
              {activeNode?.name || nodeId}
            </span>
            <span
              className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium ${
                isOnline
                  ? "bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                  : "bg-[var(--bg-surface)] text-[var(--text-muted)]"
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  isOnline ? "bg-[var(--status-ok)]" : "bg-[var(--text-muted)]"
                }`}
              />
              <span>{isOnline ? t("pa.node.online") : t("pa.node.offline")}</span>
            </span>
            {activeNode?.platform && (
              <span className="hidden rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)] sm:inline">
                {activeNode.platform}
              </span>
            )}
          </div>

          {projects.length > 0 && (
            <div className={webMode ? "hidden min-w-0 items-center gap-1.5 sm:flex" : "flex items-center gap-1.5"}>
              <FolderOpen className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
              <EquaxisSelect<string>
                size="sm"
                className="max-w-[220px]"
                ariaLabel={t("pa.sidebar.projectLabel")}
                value={activeCwd}
                options={projectOptions}
                onChange={(val) => void paSelectRemoteProject(nodeId, val)}
              />
            </div>
          )}

          <span
            className={`hidden shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium sm:inline-flex ${
              !isOnline
                ? "bg-[var(--bg-surface)] text-[var(--text-muted)]"
                : warmMatchesCwd
                  ? "bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                  : warmPool?.warming
                    ? "bg-[var(--status-warn-soft)] text-[var(--status-warn)]"
                    : "bg-[var(--bg-surface)] text-[var(--text-secondary)]"
            }`}
          >
            <Zap className="h-3 w-3" />
            <span>
              {!isOnline
                ? t("pa.node.offline")
                : warmMatchesCwd
                  ? t("pa.sidebar.warmReady")
                  : warmPool?.warming
                    ? t("pa.sidebar.warmWarming")
                    : t("pa.sidebar.warmCold")}
            </span>
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {activeSessionFile && (
            <button
              type="button"
              aria-label={t("pa.workspace.loadingHistory")}
              title={t("pa.workspace.loadingHistory")}
              disabled={!isOnline || Boolean(thread?.loadingHistory)}
              onClick={() =>
                void paLoadRemoteHistory(nodeId, {
                  sessionId: activeSessionId,
                  sessionFile: activeSessionFile
                })
              }
              className="flex h-7 w-7 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:opacity-45"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${thread?.loadingHistory ? "animate-spin" : ""}`} />
            </button>
          )}

          <button
            type="button"
            data-testid="remote-files-toggle-btn"
            aria-pressed={paFilesOpen}
            onClick={handleToggleFilesDrawer}
            className={`inline-flex h-7 items-center gap-1.5 rounded-md border px-2 text-[11.5px] font-medium transition-colors sm:px-2.5 ${
              paFilesOpen
                ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
            }`}
          >
            <FolderTree className="h-3.5 w-3.5" />
            <span>{selectByLocale(locale, "文件", "Files")}</span>
          </button>

          <button
            type="button"
            data-testid="remote-diff-toggle-btn"
            aria-pressed={paDiffOpen}
            onClick={handleToggleDiffDrawer}
            className={`inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-[11.5px] font-medium transition-colors ${
              paDiffOpen
                ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-primary)]"
                : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
            }`}
          >
            <FileDiff className="h-3.5 w-3.5" />
            <span>{t("pa.workspace.diffBtn")}</span>
            {diffFiles.length > 0 && (
              <span className="rounded-full bg-[var(--accent-soft)] px-1.5 font-mono text-[10px] tabular-nums text-[var(--accent-primary)]">
                {diffFiles.length}
              </span>
            )}
          </button>

          {!webMode && (
            <button
              type="button"
              data-testid="remote-back-local-btn"
              onClick={() => void paSelectNode("local")}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-[11.5px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              <span>{t("pa.topNav.backToLocal")}</span>
            </button>
          )}
        </div>
      </div>

      {/* 全局/离线提示条 */}
      {(paError || offlineNotice) && (
        <div
          role="alert"
          className={`flex shrink-0 items-center justify-between gap-2 border-b px-4 py-1.5 text-[12px] ${
            paError
              ? "border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] text-[var(--status-danger)]"
              : "border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)] text-[var(--status-warn)]"
          }`}
        >
          <div className="flex min-w-0 items-center gap-2">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">
              {paError || t("pa.workspace.queuedOfflineNotice")}
            </span>
          </div>
          <button
            type="button"
            aria-label={t("pa.workspace.dismissErrorAria")}
            onClick={() => {
              paClearError();
              setOfflineNotice(false);
            }}
            className="rounded p-0.5 hover:bg-black/10"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* 主体：消息区 + 可折叠 Diff 审查抽屉 */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
          <div
            ref={scrollRef}
            onScroll={handleScroll}
            className="min-h-0 flex-1 overflow-y-auto px-4 py-4"
          >
            {thread?.hasMore && (
              <div className={`mx-auto mb-4 flex w-full ${widthClass} justify-center`}>
                <button
                  type="button"
                  data-testid="remote-load-older-btn"
                  disabled={thread.loadingOlder}
                  onClick={handleLoadOlder}
                  className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3.5 py-1 text-[11.5px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--accent-primary)] hover:text-[var(--text-primary)] disabled:opacity-50"
                >
                  {thread.loadingOlder ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <History className="h-3 w-3" />
                  )}
                  <span>
                    {thread.loadingOlder
                      ? t("pa.workspace.loadingOlder")
                      : t("pa.workspace.loadOlder")}
                  </span>
                </button>
              </div>
            )}

            {thread?.loadingHistory && messages.length === 0 ? (
              <div className="flex h-full min-h-[240px] flex-col items-center justify-center gap-2 text-[12.5px] text-[var(--text-muted)]">
                <Loader2 className="h-5 w-5 animate-spin text-[var(--accent-primary)]" />
                <span>{t("pa.workspace.loadingHistory")}</span>
              </div>
            ) : showWelcome ? (
              <div className="mx-auto flex h-full min-h-[280px] max-w-2xl flex-col items-center justify-center px-4 text-center">
                <EquaxisMark
                  className="mb-3 h-12 w-12"
                  thinking={Boolean(warmPool?.warming || isRunning)}
                />
                <h2 className="font-display-equaxis text-[20px] font-semibold text-[var(--text-primary)]">
                  {t("pa.workspace.welcomeTitle", { name: activeNode?.name || nodeId })}
                  {activeCwd ? ` · ${extractBasename(activeCwd)}` : ""}
                </h2>
                <p className="mt-1.5 text-[13px] text-[var(--text-secondary)]">
                  {!isOnline
                    ? t("pa.workspace.welcomeOffline")
                    : warmMatchesCwd
                      ? t("pa.workspace.welcomeWarm", { hits: warmPool?.hits ?? 0 })
                      : t("pa.workspace.welcomeOnline")}
                </p>

                <div className="mt-6 grid w-full grid-cols-1 gap-2 sm:grid-cols-3">
                  {starters.map((st, idx) => (
                    <button
                      key={idx}
                      type="button"
                      onClick={() => {
                        paSetRemoteDraftText(draftKey, st.prompt);
                        textareaRef.current?.focus();
                      }}
                      className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/85 p-3 text-left transition-all hover:border-[var(--accent-primary)]/50 hover:bg-[var(--bg-elevated)]"
                    >
                      <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                        {st.title}
                      </div>
                      <div className="mt-1 line-clamp-2 text-[11px] leading-relaxed text-[var(--text-muted)]">
                        {st.prompt}
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <div className="space-y-4">
                {messages.map((msg) => {
                  if (msg.role === "user") {
                    return (
                      <div
                        key={msg.id}
                        className={`mx-auto flex w-full ${widthClass} flex-col items-end`}
                      >
                        <div
                          className="max-w-[82%] rounded-2xl border border-[var(--border-user-bubble)] bg-[var(--bg-user-bubble)] px-4 py-2.5 text-[length:var(--font-transcript-size)] leading-[1.68] text-[var(--text-primary)]"
                          style={{ fontFamily: "var(--font-response)" }}
                        >
                          <UserMessageContent
                            text={msg.text}
                            locale={locale}
                            attachmentsSlot={null}
                          />
                        </div>
                        <span className="mt-1 px-1 text-[10.5px] text-[var(--text-muted)]">
                          {formatMessageTime(msg.timestamp)}
                        </span>
                      </div>
                    );
                  }

                  if (msg.role === "system") {
                    return (
                      <div key={msg.id} className={`mx-auto w-full ${widthClass}`}>
                        <div className="flex items-start gap-2.5 rounded-r-xl border-l-2 border-[var(--accent-primary)] bg-[var(--accent-soft)]/70 px-3.5 py-2.5 text-[12.5px] text-[var(--text-primary)]">
                          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent-primary)]" />
                          <div className="whitespace-pre-wrap leading-relaxed">{msg.text}</div>
                        </div>
                      </div>
                    );
                  }

                  return (
                    <div
                      key={msg.id}
                      className={`group mx-auto w-full ${widthClass} space-y-2 py-1`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <EquaxisMark className="h-4.5 w-4.5" thinking={Boolean(msg.streaming)} />
                          <span className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                            Equaxis
                          </span>
                          {msg.modelLabel && (
                            <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.2 font-mono text-[10.5px] text-[var(--text-muted)]">
                              {msg.modelLabel}
                            </span>
                          )}
                          {msg.aborted && (
                            <span className="rounded bg-[var(--status-warn-soft)] px-1.5 py-0.2 text-[10.5px] font-medium text-[var(--status-warn)]">
                              {t("pa.workspace.abortedBadge")}
                            </span>
                          )}
                          {msg.planPending && (
                            <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.2 text-[10.5px] font-medium text-[var(--accent-primary)]">
                              {t("pa.workspace.planPendingBadge")}
                            </span>
                          )}
                          {msg.truncated && (
                            <span className="rounded bg-[var(--bg-surface)] px-1.5 py-0.2 text-[10.5px] text-[var(--text-muted)]">
                              {t("pa.workspace.truncatedBadge")}
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5">
                          <CopyMessageButton text={msg.text} locale={locale} />
                          <span className="text-[10.5px] tabular-nums text-[var(--text-muted)]">
                            {formatMessageTime(msg.timestamp)}
                          </span>
                        </div>
                      </div>

                      {msg.thinking && (
                        <SharedThinkingFold
                          thinking={msg.thinking}
                          streaming={Boolean(msg.streaming)}
                          verbosity={verbosity}
                          defaultView={defaultView}
                        />
                      )}

                      {msg.tools && msg.tools.length > 0 && (
                        <div className="space-y-1">
                          {msg.tools.map((tool) => (
                            <SharedToolCard key={tool.id} tool={tool} verbosity={verbosity} />
                          ))}
                        </div>
                      )}

                      {msg.text ? (
                        <ChatMarkdownContent text={msg.text} />
                      ) : msg.streaming && !msg.thinking && !msg.tools?.length ? (
                        <div className="text-[12.5px] text-[var(--text-muted)]">
                          {t("pa.workspace.emptyReply")}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* 内联远程审批 & Ask-User 交互卡片区 */}
          {visibleApprovals.length > 0 && (
            <div
              data-testid="remote-approvals-zone"
              className="shrink-0 space-y-2 border-t border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)] px-4 py-2.5"
            >
              {visibleApprovals.map((item) => {
                if (item.interactionKind === "ask_user" || item.toolName === "ask_user") {
                  return (
                    <AskUserPromptCard
                      key={item.id}
                      item={toApprovalItem(item)}
                      locale={locale}
                      widthClass={widthClass}
                      onResolve={(id, decision, rv) =>
                        handleResolveApproval(id, decision, rv, item.sessionId)
                      }
                    />
                  );
                }
                const isExpanded = Boolean(expandedApprovalIds[item.id]);
                const pending = Boolean(paResolvingApprovalIds[item.id]);
                const blocked = item.risk.toLowerCase() === "blocked";
                return (
                  <div
                    key={item.id}
                    className={`mx-auto flex w-full ${widthClass} flex-wrap items-center justify-between gap-2 rounded-xl bg-[var(--bg-surface)] px-3.5 py-2.5 text-[12px] ring-1 ring-[var(--status-warn)]/35`}
                  >
                    <div className="flex min-w-[min(100%,200px)] flex-1 items-start gap-2">
                      <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-[var(--status-warn)]" />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5 font-medium text-[var(--text-primary)]">
                          <span className="shrink-0 whitespace-nowrap rounded bg-[var(--status-warn-soft)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--status-warn)]">
                            {t("pa.workspace.approvalBadge")}
                          </span>
                          <span className="font-mono text-[11.5px] text-[var(--text-primary)]">
                            {item.toolName}
                          </span>
                          <span className="rounded border border-[var(--border-subtle)] px-1.5 py-0.2 font-mono text-[10px] uppercase text-[var(--text-muted)]">
                            {item.risk}
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedApprovalIds((prev) => ({
                              ...prev,
                              [item.id]: !prev[item.id]
                            }))
                          }
                          title={
                            isExpanded
                              ? t("pa.workspace.collapseSummary")
                              : t("pa.workspace.expandSummary")
                          }
                          className={`mt-0.5 block w-full text-left font-mono text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] ${
                            isExpanded ? "whitespace-pre-wrap break-all" : "truncate"
                          }`}
                        >
                          {item.summary}
                        </button>
                        {item.reason && item.reason !== item.summary && (
                          <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                            {item.reason}
                          </div>
                        )}
                      </div>
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        disabled={pending || blocked}
                        onClick={() =>
                          void handleResolveApproval(item.id, "approve", undefined, item.sessionId)
                        }
                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--status-ok)]/45 bg-[var(--status-ok-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--status-ok)] hover:bg-[var(--status-ok)]/20 disabled:opacity-50"
                      >
                        <Check className="h-3 w-3" />
                        <span>{t("pa.workspace.approveOnce")}</span>
                      </button>
                      {!blocked && (
                        <button
                          type="button"
                          disabled={pending}
                          onClick={() =>
                            void handleResolveApproval(
                              item.id,
                              "approve_session",
                              undefined,
                              item.sessionId
                            )
                          }
                          className="inline-flex items-center gap-1 rounded-lg border border-[var(--accent-primary)]/45 bg-[var(--accent-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent-primary)] hover:bg-[var(--accent-primary)]/20 disabled:opacity-50"
                        >
                          <ShieldCheck className="h-3 w-3" />
                          <span>{t("pa.workspace.approveSession")}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={pending}
                        onClick={() =>
                          void handleResolveApproval(item.id, "deny", undefined, item.sessionId)
                        }
                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--status-danger)] hover:bg-[var(--status-danger)]/20 disabled:opacity-50"
                      >
                        <X className="h-3 w-3" />
                        <span>{t("pa.workspace.deny")}</span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* 底部派单 / 续聊 / 控制条 */}
          <div className="shrink-0 border-t border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 pt-2.5 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-4 sm:py-3">
            <div className={`mx-auto w-full ${widthClass} space-y-2`}>
              {permissionMode === "plan" && (
                <div className="rounded-lg border border-[var(--accent-primary)]/35 bg-[var(--accent-soft)] px-3 py-1.5 text-[11.5px] text-[var(--accent-primary)]">
                  {t("pa.workspace.planBanner")}
                </div>
              )}

              <div className="rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-2.5 focus-within:border-[var(--accent-primary)]">
                <textarea
                  ref={textareaRef}
                  data-testid="remote-composer-input"
                  rows={2}
                  value={draftText}
                  onChange={(e) => {
                    paSetRemoteDraftText(draftKey, e.target.value);
                    e.target.style.height = "auto";
                    e.target.style.height = `${Math.min(160, e.target.scrollHeight)}px`;
                  }}
                  onKeyDown={(e) => {
                    if (isImeComposingKeyEvent(e)) return;
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      void handleSubmit();
                    }
                  }}
                  placeholder={
                    isRunning
                      ? t("pa.workspace.placeholderRunning")
                      : t("pa.workspace.placeholderIdle", { name: activeNode?.name || nodeId })
                  }
                  className="w-full resize-none bg-transparent text-[16px] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none sm:text-[13.5px]"
                />

                <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)]/70 pt-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <EquaxisSelect<string>
                      size="sm"
                      ariaLabel={t("pa.workspace.modeLabel")}
                      value={String(permissionMode || "default")}
                      options={modeOptions}
                      onChange={handleModeChange}
                    />
                    <EquaxisSelect<string>
                      size="sm"
                      searchable={modelsList.length > 8}
                      ariaLabel={t("pa.workspace.modelLabel")}
                      className="max-w-[200px]"
                      value={selectedModelKey || "__default__"}
                      options={modelOptions}
                      onChange={handleModelChange}
                    />
                    {(matchedModelDesc?.reasoning || matchedModelDesc?.thinkingLevels?.length) && (
                      <EquaxisSelect<string>
                        size="sm"
                        ariaLabel={t("pa.workspace.thinkingLabel")}
                        value={thinkingLevel}
                        options={thinkingOptions}
                        onChange={handleThinkingChange}
                      />
                    )}
                  </div>

                  <div className="flex items-center gap-1.5">
                    {isRunning && activeSessionId && (
                      <button
                        type="button"
                        data-testid="remote-abort-btn"
                        aria-label={t("pa.workspace.abortAria")}
                        onClick={() => void paAbortRemoteSession(nodeId, activeSessionId)}
                        className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--status-danger)]/45 bg-[var(--status-danger-soft)] px-2.5 text-[11.5px] font-medium text-[var(--status-danger)] hover:bg-[var(--status-danger)]/20"
                      >
                        <Square className="h-3 w-3" />
                        <span>{t("pa.workspace.abort")}</span>
                      </button>
                    )}

                    <button
                      type="button"
                      data-testid="remote-send-btn"
                      disabled={!draftText.trim() || sending}
                      onClick={() => void handleSubmit()}
                      className="inline-flex h-7 items-center gap-1.5 rounded-md bg-[var(--accent-primary)] px-3 text-[12px] font-medium text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-hover)] disabled:opacity-45"
                    >
                      {sending ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Send className="h-3.5 w-3.5" />
                      )}
                      <span>
                        {!isOnline
                          ? t("pa.workspace.queueOffline")
                          : isRunning
                            ? t("pa.workspace.steer")
                            : t("pa.workspace.send")}
                      </span>
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* 右侧可折叠 Git Diff 审查抽屉 */}
        {paDiffOpen && (
          <aside
            data-testid="remote-diff-drawer"
            className={
              webMode
                ? "fixed inset-0 z-40 flex h-full w-full flex-col overflow-hidden bg-[var(--bg-sidebar)] pb-[env(safe-area-inset-bottom)] md:static md:w-[380px] md:shrink-0 md:border-l md:border-[var(--border-subtle)] md:pb-0 xl:w-[460px]"
                : "flex h-full w-[380px] shrink-0 flex-col overflow-hidden border-l border-[var(--border-subtle)] bg-[var(--bg-sidebar)] xl:w-[460px]"
            }
          >
            <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3 py-2.5">
              <div className="flex min-w-0 items-center gap-2">
                <GitBranch className="h-4 w-4 shrink-0 text-[var(--accent-primary)]" />
                <div className="min-w-0">
                  <div className="truncate text-[12.5px] font-semibold text-[var(--text-primary)]">
                    {t("pa.workspace.diffTitle")}
                  </div>
                  {diffState?.overview?.branch && (
                    <div className="truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                      {diffState.overview.branch}
                    </div>
                  )}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  aria-label={t("pa.workspace.diffRefreshAria")}
                  title={t("pa.workspace.diffRefreshAria")}
                  disabled={Boolean(diffState?.loading) || !isOnline}
                  onClick={() => void paLoadRemoteDiff(nodeId, activeCwd || undefined)}
                  className="flex h-6 w-6 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-45"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${diffState?.loading ? "animate-spin" : ""}`} />
                </button>
                <button
                  type="button"
                  aria-label={t("pa.workspace.diffCloseAria")}
                  title={t("pa.workspace.diffCloseAria")}
                  onClick={() => paSetDiffOpen(false)}
                  className="flex h-6 w-6 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>

            {diffState?.error && (
              <div className="border-b border-[var(--status-danger)]/35 bg-[var(--status-danger-soft)] px-3 py-2 text-[11px] text-[var(--status-danger)]">
                {diffState.error}
              </div>
            )}

            <div className="max-h-56 shrink-0 space-y-0.5 overflow-y-auto border-b border-[var(--border-subtle)] p-2">
              {diffState?.loading && diffFiles.length === 0 ? (
                <div className="px-2 py-4 text-center text-[11.5px] text-[var(--text-muted)]">
                  {t("pa.workspace.diffLoading")}
                </div>
              ) : diffFiles.length === 0 ? (
                <div className="px-2 py-4 text-center text-[11.5px] text-[var(--text-muted)]">
                  {t("pa.workspace.diffClean")}
                </div>
              ) : (
                diffFiles.map((file) => {
                  const selected = file.path === selectedDiffFile;
                  const statusColor = file.status.includes("D")
                    ? "bg-[var(--status-danger-soft)] text-[var(--status-danger)]"
                    : file.status.includes("A") || file.status === "??"
                      ? "bg-[var(--status-ok-soft)] text-[var(--status-ok)]"
                      : "bg-[var(--status-warn-soft)] text-[var(--status-warn)]";
                  return (
                    <div
                      key={file.path}
                      className={`flex items-center gap-1 rounded-md px-2 py-1.5 transition-colors ${
                        selected
                          ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                          : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() =>
                          void paLoadRemoteDiffFile(nodeId, activeCwd, file.path)
                        }
                        className="flex min-w-0 flex-1 items-center justify-between gap-2 text-left text-[11.5px]"
                      >
                        <div className="flex min-w-0 flex-1 items-center gap-1.5">
                          <span
                            className={`shrink-0 rounded px-1 py-0.2 font-mono text-[10px] font-semibold ${statusColor}`}
                          >
                            {file.status}
                          </span>
                          <span className="truncate font-mono">{file.path}</span>
                        </div>
                        <span className="shrink-0 font-mono text-[10px] tabular-nums">
                          {file.added > 0 && (
                            <span className="text-[var(--diff-add-text)]">+{file.added} </span>
                          )}
                          {file.removed > 0 && (
                            <span className="text-[var(--diff-del-text)]">-{file.removed}</span>
                          )}
                        </span>
                      </button>
                      <button
                        type="button"
                        data-testid={`remote-diff-preview-file-${file.path}`}
                        aria-label={selectByLocale(locale, `预览 ${file.path}`, `Preview ${file.path}`)}
                        title={selectByLocale(locale, "打开完整文件预览", "Open full file preview")}
                        onClick={() => void paOpenRemoteFile(nodeId, file.path, { cwd: activeCwd })}
                        className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
                      >
                        <Eye className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  );
                })
              )}
            </div>

            <div className="min-h-0 flex-1 overflow-auto bg-[var(--bg-canvas)]">
              {!selectedDiffFile ? (
                <div className="p-4 text-[11.5px] text-[var(--text-muted)]">
                  {t("pa.workspace.diffSelectFile")}
                </div>
              ) : !selectedPatch || selectedPatch.loading ? (
                <div className="p-4 text-[11.5px] text-[var(--text-muted)]">
                  {t("pa.workspace.diffLoadingPatch")}
                </div>
              ) : selectedPatch.error ? (
                <div className="p-4 text-[11.5px] text-[var(--status-danger)]">
                  {selectedPatch.error}
                </div>
              ) : (
                <div>
                  {selectedPatch.truncated && (
                    <div className="border-b border-[var(--status-warn)]/30 bg-[var(--status-warn-soft)] px-3 py-1.5 text-[11px] text-[var(--status-warn)]">
                      {t("pa.workspace.diffTruncated")}
                    </div>
                  )}
                  {selectedPatch.patch ? (
                    <div className="py-1 font-mono text-[11px] leading-[1.55]">
                      {selectedPatch.patch.split(/\r?\n/).map((line, idx) => {
                        const cls =
                          line.startsWith("+") && !line.startsWith("+++")
                            ? "bg-[var(--diff-add-bg)] text-[var(--diff-add-text)]"
                            : line.startsWith("-") && !line.startsWith("---")
                              ? "bg-[var(--diff-del-bg)] text-[var(--diff-del-text)]"
                              : line.startsWith("@@")
                                ? "bg-[var(--accent-soft)]/50 text-[var(--accent-primary)]"
                                : "text-[var(--text-secondary)]";
                        return (
                          <div key={idx} className={`whitespace-pre px-3 ${cls}`}>
                            {line || " "}
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="p-4 text-[11.5px] text-[var(--text-muted)]">
                      {t("pa.workspace.diffNoText")}
                    </div>
                  )}
                </div>
              )}
            </div>
          </aside>
        )}

        {/* 右侧可折叠远程文件树与富格式文件预览抽屉 */}
        {paFilesOpen && (
          <RemoteFilesDrawer
            nodeId={nodeId}
            cwd={activeCwd}
            isOnline={isOnline}
            webMode={webMode}
          />
        )}
      </div>
    </div>
  );
};
