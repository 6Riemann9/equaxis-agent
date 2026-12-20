import React from "react";
import { RemoteApprovalsZone } from "./workspace/RemoteApprovalsZone";
import { RemoteNodeComposer } from "./workspace/RemoteNodeComposer";
import { RemoteNodeHeaderBar, RemoteNodeStatusBanner } from "./workspace/RemoteNodeHeaderBar";
import { RemoteSideDrawers } from "./workspace/RemoteSideDrawers";
import { RemoteThreadTranscript } from "./workspace/RemoteThreadTranscript";
import { useRemoteNodeController } from "./workspace/useRemoteNodeController";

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
  const ctrl = useRemoteNodeController();
  const nodeDisplayName = ctrl.activeNode?.name || ctrl.nodeId;

  return (
    <div
      data-testid="remote-node-workspace"
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)]"
    >
      <RemoteNodeHeaderBar
        locale={ctrl.locale}
        t={ctrl.t}
        webMode={webMode}
        onOpenSidebar={onOpenSidebar}
        sidebarCollapsed={sidebarCollapsed}
        onExpandSidebar={onExpandSidebar}
        nodeId={ctrl.nodeId}
        activeNode={ctrl.activeNode}
        isOnline={ctrl.isOnline}
        isRunning={ctrl.isRunning}
        warmPool={ctrl.warmPool}
        warmMatchesCwd={ctrl.warmMatchesCwd}
        activeCwd={ctrl.activeCwd}
        projectOptions={ctrl.projectOptions}
        hasProjects={ctrl.projects.length > 0}
        activeSessionFile={ctrl.activeSessionFile}
        loadingHistory={Boolean(ctrl.thread?.loadingHistory)}
        paFilesOpen={ctrl.paFilesOpen}
        paDiffOpen={ctrl.paDiffOpen}
        diffCount={ctrl.diffFiles.length}
        onSelectProject={(val) => void ctrl.paSelectRemoteProject(ctrl.nodeId, val)}
        onRefreshHistory={ctrl.handleRefreshHistory}
        onToggleFilesDrawer={ctrl.handleToggleFilesDrawer}
        onToggleDiffDrawer={ctrl.handleToggleDiffDrawer}
        onBackToLocal={() => void ctrl.paSelectNode("local")}
      />

      <RemoteNodeStatusBanner
        t={ctrl.t}
        paError={ctrl.paError}
        offlineNotice={ctrl.offlineNotice}
        onDismiss={ctrl.handleDismissStatusBanner}
      />

      {/* 主体：消息区 + 可折叠 Diff / 远程文件审查抽屉 */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
          <RemoteThreadTranscript
            scrollRef={ctrl.scrollRef}
            onScroll={ctrl.handleScroll}
            locale={ctrl.locale}
            t={ctrl.t}
            widthClass={ctrl.widthClass}
            verbosity={ctrl.verbosity}
            defaultView={ctrl.defaultView}
            thread={ctrl.thread}
            messages={ctrl.messages}
            showWelcome={ctrl.showWelcome}
            nodeDisplayName={nodeDisplayName}
            activeCwd={ctrl.activeCwd}
            isOnline={ctrl.isOnline}
            isRunning={ctrl.isRunning}
            warmPool={ctrl.warmPool}
            warmMatchesCwd={ctrl.warmMatchesCwd}
            starters={ctrl.starters}
            onLoadOlder={ctrl.handleLoadOlder}
            onPickStarter={ctrl.handlePickStarter}
          />

          <RemoteApprovalsZone
            locale={ctrl.locale}
            t={ctrl.t}
            widthClass={ctrl.widthClass}
            visibleApprovals={ctrl.visibleApprovals}
            expandedApprovalIds={ctrl.expandedApprovalIds}
            resolvingApprovalIds={ctrl.paResolvingApprovalIds}
            onToggleExpand={ctrl.handleToggleApprovalExpand}
            onResolveApproval={ctrl.handleResolveApproval}
          />

          <RemoteNodeComposer
            t={ctrl.t}
            widthClass={ctrl.widthClass}
            textareaRef={ctrl.textareaRef}
            nodeDisplayName={nodeDisplayName}
            draftText={ctrl.draftText}
            isOnline={ctrl.isOnline}
            isRunning={ctrl.isRunning}
            sending={ctrl.sending}
            activeSessionId={ctrl.activeSessionId}
            permissionMode={ctrl.permissionMode}
            selectedModelKey={ctrl.selectedModelKey}
            matchedModelDesc={ctrl.matchedModelDesc}
            modelsCount={ctrl.modelsList.length}
            thinkingLevel={ctrl.thinkingLevel}
            modeOptions={ctrl.modeOptions}
            modelOptions={ctrl.modelOptions}
            thinkingOptions={ctrl.thinkingOptions}
            onDraftChange={ctrl.handleDraftChange}
            onModeChange={ctrl.handleModeChange}
            onModelChange={ctrl.handleModelChange}
            onThinkingChange={ctrl.handleThinkingChange}
            onAbort={() => void ctrl.paAbortRemoteSession(ctrl.nodeId, ctrl.activeSessionId)}
            onSubmit={ctrl.handleSubmit}
          />
        </div>

        <RemoteSideDrawers
          locale={ctrl.locale}
          t={ctrl.t}
          webMode={webMode}
          nodeId={ctrl.nodeId}
          activeCwd={ctrl.activeCwd}
          isOnline={ctrl.isOnline}
          paDiffOpen={ctrl.paDiffOpen}
          paFilesOpen={ctrl.paFilesOpen}
          diffState={ctrl.diffState}
          diffFiles={ctrl.diffFiles}
          selectedDiffFile={ctrl.selectedDiffFile}
          selectedPatch={ctrl.selectedPatch}
          onRefreshDiff={() => void ctrl.paLoadRemoteDiff(ctrl.nodeId, ctrl.activeCwd || undefined)}
          onCloseDiff={() => ctrl.paSetDiffOpen(false)}
          onSelectDiffFile={(filePath) =>
            void ctrl.paLoadRemoteDiffFile(ctrl.nodeId, ctrl.activeCwd, filePath)
          }
          onPreviewFile={(filePath) =>
            void ctrl.paOpenRemoteFile(ctrl.nodeId, filePath, { cwd: ctrl.activeCwd })
          }
        />
      </div>
    </div>
  );
};
