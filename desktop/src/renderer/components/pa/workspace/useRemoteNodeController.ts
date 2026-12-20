import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ApprovalDecision, PermissionMode } from "@shared/protocol";
import { useT } from "../../../lib/i18n";
import { makePaDiffKey, makePaThreadKey } from "../../../store/slices/pa-remote-runtime";
import { getTranscriptWidthClass, useDesktopStore } from "../../../store/useDesktopStore";
import {
  buildRemoteModeOptions,
  buildRemoteModelOptions,
  buildRemoteProjectOptions,
  buildRemoteThinkingOptions,
  collectVisibleApprovals,
  isWarmPoolReadyForCwd,
  parseRemoteModelSelectionKey
} from "./remote-workspace-helpers";

/** 远程节点工作台状态编排与跨节点异步防竞态控制器 */
export function useRemoteNodeController() {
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
  const warmMatchesCwd = isWarmPoolReadyForCwd(warmPool, activeCwd);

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
  const nodeGenRef = useRef(0);
  const submitSeqRef = useRef(0);

  // 合并节点快照待审批与实时事件推送审批，过滤刚处理完的防抖窗口条目
  const visibleApprovals = useMemo(
    () =>
      collectVisibleApprovals({
        isOnline,
        pendingApprovals: activeNode?.pendingApprovals,
        liveApprovals: paLiveApprovalsByNode[nodeId],
        recentlyResolvedApprovals: paRecentlyResolvedApprovals,
        activeSessionId
      }),
    [
      isOnline,
      activeNode?.pendingApprovals,
      paLiveApprovalsByNode,
      paRecentlyResolvedApprovals,
      nodeId,
      activeSessionId
    ]
  );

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

  // 节点切换时递增值守世代号并清理瞬态发送提示，阻断晚到异步回写污染新节点
  useEffect(() => {
    nodeGenRef.current += 1;
    setOfflineNotice(false);
    setSending(false);
  }, [nodeId]);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    followBottomRef.current = dist < 48;
  }, []);

  const handleLoadOlder = useCallback(() => {
    if (!thread || !thread.hasMore || thread.loadingOlder || !thread.sessionFile) return;
    prevScrollHeightRef.current = scrollRef.current?.scrollHeight ?? null;
    void paLoadRemoteHistory(nodeId, {
      sessionId: thread.sessionId,
      sessionFile: thread.sessionFile,
      older: true
    });
  }, [thread, paLoadRemoteHistory, nodeId]);

  const handleRefreshHistory = useCallback(() => {
    if (!activeSessionFile) return;
    void paLoadRemoteHistory(nodeId, {
      sessionId: activeSessionId,
      sessionFile: activeSessionFile
    });
  }, [activeSessionFile, paLoadRemoteHistory, nodeId, activeSessionId]);

  const handleSubmit = useCallback(async () => {
    const text = draftText.trim();
    if (!text || sending) return;
    const submitNodeGen = nodeGenRef.current;
    const submitSeq = ++submitSeqRef.current;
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
      if (nodeGenRef.current === submitNodeGen) {
        if (ok && !isOnline) {
          setOfflineNotice(true);
        }
        if (textareaRef.current) {
          textareaRef.current.style.height = "auto";
        }
      }
    } finally {
      if (nodeGenRef.current === submitNodeGen && submitSeqRef.current === submitSeq) {
        setSending(false);
      }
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

  const handleToggleDiffDrawer = useCallback(() => {
    const next = !paDiffOpen;
    paSetDiffOpen(next);
    if (next && isOnline) {
      void paLoadRemoteDiff(nodeId, activeCwd || undefined);
    }
  }, [paDiffOpen, paSetDiffOpen, isOnline, paLoadRemoteDiff, nodeId, activeCwd]);

  const handleToggleFilesDrawer = useCallback(() => {
    const next = !paFilesOpen;
    paSetFilesOpen(next);
    if (next && isOnline) {
      void paLoadRemoteFiles(nodeId, activeCwd || undefined);
    }
  }, [paFilesOpen, paSetFilesOpen, isOnline, paLoadRemoteFiles, nodeId, activeCwd]);

  const handleModeChange = useCallback(
    (nextMode: string) => {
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
    },
    [activeSessionId, isOnline, paSetRemoteControl, nodeId, paSetRemoteDraftPermissionMode]
  );

  const handleModelChange = useCallback(
    (nextKey: string) => {
      if (!nextKey || nextKey === "__default__") {
        paSetRemoteDraftModel(nodeId, null);
        return;
      }
      const parsed = parseRemoteModelSelectionKey(nextKey);
      if (!parsed) return;
      if (activeSessionId && isOnline) {
        void paSetRemoteControl({
          nodeId,
          sessionId: activeSessionId,
          action: "set_model",
          provider: parsed.provider,
          modelId: parsed.modelId
        });
      } else {
        paSetRemoteDraftModel(nodeId, parsed);
      }
    },
    [activeSessionId, isOnline, paSetRemoteControl, nodeId, paSetRemoteDraftModel]
  );

  const handleThinkingChange = useCallback(
    (nextLevel: string) => {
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
    },
    [activeSessionId, isOnline, paSetRemoteControl, nodeId, paSetRemoteDraftThinkingLevel]
  );

  const handleResolveApproval = useCallback(
    async (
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
    },
    [paResolveRemoteApproval, nodeId, activeSessionId]
  );

  const handleToggleApprovalExpand = useCallback((approvalId: string) => {
    setExpandedApprovalIds((prev) => ({
      ...prev,
      [approvalId]: !prev[approvalId]
    }));
  }, []);

  const handleDismissStatusBanner = useCallback(() => {
    paClearError();
    setOfflineNotice(false);
  }, [paClearError]);

  const handlePickStarter = useCallback(
    (prompt: string) => {
      paSetRemoteDraftText(draftKey, prompt);
      textareaRef.current?.focus();
    },
    [paSetRemoteDraftText, draftKey]
  );

  const handleDraftChange = useCallback(
    (nextValue: string) => {
      paSetRemoteDraftText(draftKey, nextValue);
    },
    [paSetRemoteDraftText, draftKey]
  );

  const projectOptions = useMemo(() => buildRemoteProjectOptions(projects), [projects]);
  const modeOptions = useMemo(() => buildRemoteModeOptions(locale), [locale]);
  const modelOptions = useMemo(
    () => buildRemoteModelOptions(modelsList, t("pa.workspace.modelDefault")),
    [modelsList, t]
  );
  const thinkingOptions = useMemo(
    () => buildRemoteThinkingOptions(matchedModelDesc?.thinkingLevels),
    [matchedModelDesc]
  );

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

  return {
    locale,
    t,
    verbosity,
    widthClass,
    defaultView,
    nodeId,
    activeNode,
    projects,
    activeCwd,
    activeSessionId,
    activeSessionFile,
    thread,
    messages,
    showWelcome,
    starters,
    draftText,
    isOnline,
    isRunning,
    warmPool,
    warmMatchesCwd,
    permissionMode,
    modelsList,
    selectedModelKey,
    matchedModelDesc,
    thinkingLevel,
    paError,
    offlineNotice,
    sending,
    paDiffOpen,
    paFilesOpen,
    diffState,
    diffFiles,
    selectedDiffFile,
    selectedPatch,
    visibleApprovals,
    expandedApprovalIds,
    paResolvingApprovalIds,
    projectOptions,
    modeOptions,
    modelOptions,
    thinkingOptions,
    scrollRef,
    textareaRef,
    paSelectNode,
    paSelectRemoteProject,
    paAbortRemoteSession,
    paSetDiffOpen,
    paLoadRemoteDiff,
    paLoadRemoteDiffFile,
    paOpenRemoteFile,
    handleScroll,
    handleLoadOlder,
    handleRefreshHistory,
    handleSubmit,
    handleToggleDiffDrawer,
    handleToggleFilesDrawer,
    handleModeChange,
    handleModelChange,
    handleThinkingChange,
    handleResolveApproval,
    handleToggleApprovalExpand,
    handleDismissStatusBanner,
    handlePickStarter,
    handleDraftChange
  };
}
