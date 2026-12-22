import React from "react";
import {
  Archive,
  ArchiveRestore,
  ChevronDown,
  ChevronRight,
  Download,
  ExternalLink,
  FolderInput,
  FolderPlus,
  GitBranch,
  Layers,
  Loader2,
  Plus,
  Shield,
  Sparkles,
  Trash2,
  X
} from "lucide-react";
import type { ReliabilityMode, RuntimeProfileId } from "@shared/protocol";
import { redactSessionPreview, resolveSessionDisplayTitle } from "@shared/session-naming";
import { EquaxisSelect } from "../ui/EquaxisSelect";
import {
  SegmentedControl,
  SelectControl,
  SettingRow,
  SettingSection,
  ToggleSwitch
} from "./SettingsPrimitives";
import {
  configToDraft,
  describeProjectModelSetting,
  formatFileSize,
  isSameWorkspacePath
} from "./project-config-helpers";
import { ProjectDefaultPermissionRow } from "./ProjectDefaultPermissionRow";
import { ProjectExternalRootsSection } from "./ProjectExternalRootsSection";
import { ProjectSandboxNetworkSection } from "./ProjectSandboxNetworkSection";
import { ProjectDetailHeader, ProjectEmptyState } from "./projects/ProjectDetailHeader";
import {
  canRestoreProjectForSession,
  formatShortTime,
  resolveDefaultReassignTarget
} from "./projects/sessions-governance-helpers";
import { SessionsBatchToolbar } from "./projects/SessionsBatchToolbar";
import { useProjectDetailController } from "./projects/useProjectDetailController";
import { useSessionsGovernanceController } from "./projects/useSessionsGovernanceController";

export { canRestoreProjectForSession };

export const ProjectDetailTab: React.FC = () => {
  const ctrl = useProjectDetailController();
  const { t, selectedProject, config, draft, setDraft } = ctrl;

  if (!selectedProject) {
    return (
      <ProjectEmptyState
        t={t}
        addingProject={ctrl.addingProject}
        manualPathOpen={ctrl.manualPathOpen}
        manualPathInput={ctrl.manualPathInput}
        error={ctrl.error}
        onPickOrOpenManual={() => void ctrl.handlePickOrOpenManual()}
        onToggleManualPath={() => ctrl.setManualPathOpen((v) => !v)}
        onChangeManualPath={ctrl.setManualPathInput}
        onSubmitManualPath={ctrl.handleAddManualPath}
      />
    );
  }

  return (
    <div className="space-y-5" data-testid="project-detail-panel">
      <ProjectDetailHeader
        t={t}
        activeCwd={ctrl.activeCwd}
        selectedProject={selectedProject}
        missingProjects={ctrl.missingProjects}
        missingProjectsCount={ctrl.missingProjectsCount}
        config={config}
        nameInput={ctrl.nameInput}
        manualPathOpen={ctrl.manualPathOpen}
        manualPathInput={ctrl.manualPathInput}
        addingProject={ctrl.addingProject}
        removing={ctrl.removing}
        pruningMissing={ctrl.pruningMissing}
        error={ctrl.error}
        saveNotice={ctrl.saveNotice}
        onChangeNameInput={ctrl.setNameInput}
        onRenameProject={() => void ctrl.handleRenameProject()}
        onPickOrOpenManual={() => void ctrl.handlePickOrOpenManual()}
        onToggleManualPath={() => ctrl.setManualPathOpen((v) => !v)}
        onChangeManualPath={ctrl.setManualPathInput}
        onSubmitManualPath={ctrl.handleAddManualPath}
        onTogglePin={() => void ctrl.updateProject(selectedProject.path, { pinned: !selectedProject.pinned })}
        onOpenWorkspace={() => {
          void ctrl.switchWorkspace(selectedProject.path);
          ctrl.setOpen(false);
        }}
        onRemoveProject={() => void ctrl.handleRemoveProject()}
        onPruneMissingProjects={() => void ctrl.handlePruneMissingProjects()}
      />

      {ctrl.loading ? (
        <div className="flex items-center gap-2 py-8 text-[12.5px] text-[var(--text-muted)]">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>{t("projects.loadingConfig")}</span>
        </div>
      ) : !selectedProject.exists ? (
        <div className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 p-4 text-[12.5px] text-[var(--text-secondary)]">
          <p>{t("projects.missingDirNotice")}</p>
        </div>
      ) : draft ? (
        <>
          <SettingSection
            title={t("projects.instructionsSection")}
            description={t("projects.instructionsSectionDesc")}
          >
            <div className="space-y-2 px-4 py-3">
              <div className="flex items-center justify-between">
                <label
                  htmlFor="eq-project-instructions"
                  className="text-[13px] font-medium text-[var(--text-primary)]"
                >
                  {t("projects.systemInstructions")}
                </label>
                <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                  desktop.instructions
                </span>
              </div>
              <textarea
                id="eq-project-instructions"
                data-testid="project-instructions-input"
                rows={4}
                value={draft.instructions}
                onChange={(e) => setDraft({ ...draft, instructions: e.target.value })}
                placeholder={t("projects.instructionsPlaceholder")}
                className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] p-2.5 text-[12.5px] leading-relaxed text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-primary)]"
              />
            </div>

            <SettingRow
              icon={<Sparkles className="h-4 w-4 text-[var(--accent-primary)]" />}
              title={t("projects.defaultModel")}
              description={describeProjectModelSetting(config, draft.modelKey, t.locale === "zh")}
              control={
                <SelectControl
                  value={draft.modelKey}
                  options={ctrl.modelOptions}
                  onChange={(val) => setDraft({ ...draft, modelKey: val })}
                  className="w-full min-w-0 max-w-full sm:w-[220px]"
                />
              }
            />

            <ProjectDefaultPermissionRow
              locale={t.locale}
              value={draft.defaultPermissionMode}
              sandboxed={ctrl.sandboxed}
              onChange={(nextMode) =>
                setDraft((prev) => (prev ? { ...prev, defaultPermissionMode: nextMode } : prev))
              }
            />
          </SettingSection>

          <SettingSection title={t("projects.runtimeSection")} description={t("projects.runtimeSectionDesc")}>
            {/* 常规视图去档位化：默认以全量智能按需启用呈现，Profile 降级切换收敛至可折叠高级调试选项 */}
            <div className="px-4 py-3">
              <div className="flex items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-2.5">
                  <Layers className="h-4 w-4 shrink-0 text-[var(--accent-primary)]" />
                  <div className="min-w-0">
                    <div className="text-[13px] font-medium text-[var(--text-primary)]">
                      {t("projects.extensionsCapabilities")}
                    </div>
                    <div className="text-[11px] text-[var(--text-muted)]">
                      {t("projects.capabilitiesActiveHint", { profile: draft.runtimeProfile })}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => ctrl.setDebugOptionsOpen((v) => !v)}
                  className="inline-flex items-center gap-1 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                >
                  {ctrl.debugOptionsOpen ? (
                    <ChevronDown className="h-3.5 w-3.5" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5" />
                  )}
                  {t("projects.advancedDebugOptions")}
                </button>
              </div>
              {ctrl.debugOptionsOpen && (
                <div className="mt-2.5 flex items-center justify-between gap-3 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-base)] px-3 py-2">
                  <span className="text-[11px] text-[var(--text-secondary)]">
                    {t("projects.runtimeProfileDebug")}
                  </span>
                  <SegmentedControl<RuntimeProfileId>
                    value={draft.runtimeProfile}
                    options={[
                      { value: "raw", label: "raw" },
                      { value: "minimal", label: "minimal" },
                      { value: "full", label: "full" }
                    ]}
                    onChange={(runtimeProfile) => setDraft({ ...draft, runtimeProfile })}
                  />
                </div>
              )}
            </div>

            <SettingRow
              icon={<Shield className="h-4 w-4 text-[var(--accent-primary)]" />}
              title={t("projects.reliabilityMode")}
              description={t("projects.reliabilityDesc")}
              control={
                <SegmentedControl<ReliabilityMode>
                  value={draft.reliabilityMode}
                  options={[
                    { value: "enforce", label: t("projects.reliabilityEnforce") },
                    { value: "audit", label: t("projects.reliabilityAudit") },
                    { value: "off", label: t("projects.reliabilityOff") }
                  ]}
                  onChange={(reliabilityMode) => setDraft({ ...draft, reliabilityMode })}
                />
              }
            />

            <SettingRow
              icon={<GitBranch className="h-4 w-4 text-[var(--accent-primary)]" />}
              title={t("projects.worktreeIsolation")}
              description={t("projects.worktreeIsolationDesc")}
              control={
                <ToggleSwitch
                  checked={draft.worktreeEnabled}
                  label={t("projects.worktreeIsolationAria")}
                  onChange={(worktreeEnabled) => setDraft({ ...draft, worktreeEnabled })}
                />
              }
            />

            <SettingRow
              title={t("projects.worktreeLocation")}
              description={t("projects.worktreeLocationDesc")}
              indented
              control={
                <span
                  data-testid="project-worktree-location-readonly"
                  className="inline-flex flex-wrap items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-chrome)] px-2.5 py-1 text-[11.5px] text-[var(--text-secondary)]"
                >
                  <span>{t("projects.worktreeGlobalRoot")}</span>
                  <code className="font-mono text-[10.5px] text-[var(--text-muted)]">
                    ~/.equaxis/projects/&lt;slug&gt;/runtime/worktrees
                  </code>
                </span>
              }
            />
          </SettingSection>

          <ProjectExternalRootsSection
            locale={t.locale}
            projectPath={selectedProject.path}
            externalEditPolicy={draft.externalEditPolicy}
            externalEditRoots={draft.externalEditRoots}
            onChangePolicy={(externalEditPolicy) => setDraft({ ...draft, externalEditPolicy })}
            onChangeRoots={(externalEditRoots) => setDraft({ ...draft, externalEditRoots })}
          />

          <ProjectSandboxNetworkSection
            locale={t.locale}
            workspaceTrusted={Boolean(config?.workspaceTrusted)}
            networkPolicy={draft.sandboxNetworkPolicy}
            allowedHosts={draft.sandboxNetworkAllowedHosts}
            allowTunFakeIp={draft.sandboxNetworkAllowTunFakeIp}
            onChangeNetworkPolicy={(sandboxNetworkPolicy) => setDraft({ ...draft, sandboxNetworkPolicy })}
            onChangeAllowedHosts={(sandboxNetworkAllowedHosts) => setDraft({ ...draft, sandboxNetworkAllowedHosts })}
            onChangeAllowTunFakeIp={(sandboxNetworkAllowTunFakeIp) => setDraft({ ...draft, sandboxNetworkAllowTunFakeIp })}
          />

          <SettingSection
            title={t("projects.envSection")}
            description={t("projects.envSectionDesc")}
            action={
              <button
                type="button"
                data-testid="project-env-add-btn"
                onClick={() => setDraft({ ...draft, env: [...draft.env, { key: "", value: "" }] })}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>{t("projects.addEnvVar")}</span>
              </button>
            }
          >
            {draft.env.length === 0 ? (
              <div className="px-4 py-4 text-[12px] text-[var(--text-muted)]">{t("projects.noEnvVars")}</div>
            ) : (
              <div className="space-y-2 p-3">
                {draft.env.map((item, idx) => (
                  <div key={idx} className="grid grid-cols-1 gap-2 @[520px]:grid-cols-[minmax(0,168px)_minmax(0,1fr)_auto] @[520px]:items-center">
                    <input
                      value={item.key}
                      onChange={(e) => {
                        const next = [...draft.env];
                        next[idx] = { ...next[idx], key: e.target.value };
                        setDraft({ ...draft, env: next });
                      }}
                      placeholder="KEY_NAME"
                      className="h-8 w-full min-w-0 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                    />
                    <input
                      value={item.value}
                      onChange={(e) => {
                        const next = [...draft.env];
                        next[idx] = { ...next[idx], value: e.target.value };
                        setDraft({ ...draft, env: next });
                      }}
                      placeholder="value"
                      className="h-8 w-full min-w-0 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)]"
                    />
                    <button
                      type="button"
                      onClick={() => setDraft({ ...draft, env: draft.env.filter((_, i) => i !== idx) })}
                      aria-label={t("projects.removeEnvVar")}
                      className="flex h-8 w-8 shrink-0 items-center justify-center justify-self-end rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--status-danger)]"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </SettingSection>

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              disabled={!ctrl.isDirty || ctrl.saving}
              onClick={() => config && setDraft(configToDraft(config))}
              className="rounded-lg border border-[var(--border-subtle)] px-3.5 py-1.5 text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-45"
            >
              {t("projects.resetChanges")}
            </button>
            <button
              type="button"
              data-testid="project-config-save"
              disabled={!ctrl.isDirty || ctrl.saving}
              onClick={() => void ctrl.handleSaveConfig()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-4 py-1.5 text-[12px] font-semibold text-[var(--accent-ink)] transition-opacity disabled:opacity-45"
            >
              {ctrl.saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              <span>{t("projects.saveConfig")}</span>
            </button>
          </div>
        </>
      ) : null}
    </div>
  );
};

export const SessionsGovernanceTab: React.FC = () => {
  const ctrl = useSessionsGovernanceController();
  const { t, availableTargetProjects, busyId } = ctrl;

  return (
    <div className="space-y-5" data-testid="sessions-governance-panel">
      <SessionsBatchToolbar
        t={t}
        loading={ctrl.loading}
        busyId={busyId}
        error={ctrl.error}
        notice={ctrl.notice}
        query={ctrl.query}
        filter={ctrl.filter}
        counts={ctrl.counts}
        visibleSelectedCount={ctrl.visibleSelectedCount}
        confirmBatchDelete={ctrl.confirmBatchDelete}
        onRefresh={() => void ctrl.loadAll()}
        onCreateUnassigned={() => void ctrl.handleCreateUnassigned()}
        onChangeQuery={ctrl.setQuery}
        onChangeFilter={ctrl.setFilter}
        onSelectAllVisible={() => ctrl.setSelectedIds(new Set(ctrl.visibleEntries.map((item) => item.id)))}
        onClearSelection={() => {
          ctrl.setSelectedIds(new Set());
          ctrl.setConfirmBatchDelete(false);
        }}
        onBatchArchive={(archived) => void ctrl.handleBatchArchive(archived)}
        onConfirmBatchDeleteChange={ctrl.setConfirmBatchDelete}
        onBatchDelete={() => void ctrl.handleBatchDelete()}
      />

      <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/65">
        {ctrl.loading && ctrl.allEntries.length === 0 ? (
          <div className="flex items-center justify-center gap-2 py-10 text-[12.5px] text-[var(--text-muted)]">
            <Loader2 className="h-4 w-4 animate-spin" />
            <span>{t("sessionsGov.scanning")}</span>
          </div>
        ) : ctrl.visibleEntries.length === 0 ? (
          <div className="px-4 py-8 text-center text-[12.5px] text-[var(--text-muted)]">{t("sessionsGov.empty")}</div>
        ) : (
          ctrl.visibleEntries.map((entry) => {
            const isChecked = ctrl.selectedIds.has(entry.id);
            const title = resolveSessionDisplayTitle(entry, entry.customName);
            const targetValue =
              ctrl.reassignTargets[entry.id] || resolveDefaultReassignTarget(availableTargetProjects, entry.cwd);
            const canRestoreProject = canRestoreProjectForSession(entry, ctrl.registeredProjects);

            return (
              <div
                key={entry.id}
                data-testid={`gov-session-${entry.id}`}
                className="flex flex-col gap-2.5 px-4 py-3 transition-colors hover:bg-[var(--bg-hover)]/45"
              >
                <div className="flex items-start gap-2.5">
                  <input
                    type="checkbox"
                    checked={isChecked}
                    onChange={() => ctrl.toggleSelect(entry.id)}
                    aria-label={title}
                    className="mt-1 h-3.5 w-3.5 rounded border-[var(--border-strong)] accent-[var(--accent-primary)]"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-[13px] font-medium text-[var(--text-primary)]">{title}</span>
                      {entry.isScratchSession ? (
                        <span className="rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--accent-primary)]">
                          {t("sessionsGov.badgeScratch")}
                        </span>
                      ) : !entry.cwdExists ? (
                        <span className="rounded-full bg-[var(--status-danger-soft)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--status-danger)]">
                          {t("sessionsGov.badgeMissingDir")}
                        </span>
                      ) : entry.registeredProjectName ? (
                        <span className="rounded-full bg-[var(--status-ok-soft)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--status-ok)]">
                          {entry.registeredProjectName}
                        </span>
                      ) : (
                        <span className="rounded-full bg-[var(--status-warn-soft)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--status-warn)]">
                          {t("sessionsGov.badgeUnregistered")}
                        </span>
                      )}
                      {entry.archived && (
                        <span className="rounded-full bg-[var(--bg-surface)] px-2 py-0.5 text-[10.5px] text-[var(--text-muted)]">
                          {t("sessionsGov.badgeArchived")}
                        </span>
                      )}
                    </div>
                    {entry.firstMessage && (
                      <div className="mt-0.5 truncate text-[11.5px] text-[var(--text-secondary)]">
                        {redactSessionPreview(entry.firstMessage)}
                      </div>
                    )}
                    <div className="mt-1 flex flex-wrap items-center gap-2 font-mono text-[10.5px] text-[var(--text-muted)]">
                      <span className="max-w-full truncate sm:max-w-[340px]">{entry.cwd || "(none)"}</span>
                      <span>·</span>
                      <span>
                        {entry.messageCount} {t("sessionsGov.msgsSuffix")}
                      </span>
                      <span>·</span>
                      <span>{formatFileSize(entry.fileSizeBytes)}</span>
                      <span>·</span>
                      <span>{formatShortTime(entry.updatedAt, t)}</span>
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pl-6">
                  <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
                    {availableTargetProjects.length > 0 && (
                      <>
                        <FolderInput className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                        <EquaxisSelect
                          size="sm"
                          value={targetValue}
                          onChange={(val) => ctrl.setReassignTargets((prev) => ({ ...prev, [entry.id]: val }))}
                          ariaLabel={t("sessionsGov.targetProjectAria")}
                          className="w-[176px]"
                          options={availableTargetProjects.map((proj) => ({ value: proj.path, label: proj.name }))}
                        />
                        <button
                          type="button"
                          disabled={busyId === entry.id || !targetValue || isSameWorkspacePath(targetValue, entry.cwd)}
                          onClick={() => void ctrl.handleReassign(entry)}
                          className="h-7 shrink-0 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)] disabled:opacity-40"
                        >
                          {t("sessionsGov.reassignBtn")}
                        </button>
                      </>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {canRestoreProject && (
                      <button
                        type="button"
                        data-testid={`gov-restore-project-${entry.id}`}
                        disabled={busyId === entry.id || busyId === "__batch__"}
                        onClick={() => void ctrl.handleRestoreProject(entry)}
                        className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--accent-primary)]/45 bg-[var(--accent-soft)]/50 px-2 text-[11px] font-medium text-[var(--accent-primary)] hover:border-[var(--accent-primary)] disabled:opacity-45"
                      >
                        <FolderPlus className="h-3 w-3" />
                        <span>{t("sessionsGov.restoreProject")}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void ctrl.handleOpenSession(entry)}
                      className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-primary)]"
                    >
                      <ExternalLink className="h-3 w-3" />
                      <span>{t("sessionsGov.open")}</span>
                    </button>
                    <button
                      type="button"
                      disabled={busyId === entry.id}
                      onClick={() => void ctrl.handleExport(entry, "markdown")}
                      className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      <Download className="h-3 w-3" />
                      <span>MD</span>
                    </button>
                    <button
                      type="button"
                      disabled={busyId === entry.id}
                      onClick={() => void ctrl.handleExport(entry, "json")}
                      className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      <Download className="h-3 w-3" />
                      <span>JSON</span>
                    </button>
                    <button
                      type="button"
                      disabled={busyId === entry.id || busyId === "__batch__"}
                      onClick={() => void ctrl.handleArchiveOne(entry)}
                      className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-45"
                    >
                      {entry.archived ? (
                        <>
                          <ArchiveRestore className="h-3 w-3" />
                          <span>{t("sessionsGov.restore")}</span>
                        </>
                      ) : (
                        <>
                          <Archive className="h-3 w-3" />
                          <span>{t("sessionsGov.archive")}</span>
                        </>
                      )}
                    </button>
                    {ctrl.confirmDeleteId === entry.id ? (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          disabled={busyId === entry.id}
                          onClick={() => void ctrl.handleDeleteOne(entry.id)}
                          className="h-7 rounded-md bg-[var(--status-danger)] px-2 text-[11px] font-semibold text-[var(--status-danger-ink)]"
                        >
                          {t("sessionsGov.confirmDeleteOne")}
                        </button>
                        <button
                          type="button"
                          onClick={() => ctrl.setConfirmDeleteId(null)}
                          className="h-7 rounded-md border border-[var(--border-subtle)] px-2 text-[11px] text-[var(--text-secondary)]"
                        >
                          {t("sessionsGov.cancel")}
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => ctrl.setConfirmDeleteId(entry.id)}
                        className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px] text-[var(--status-danger)] hover:border-[var(--status-danger)]/40"
                      >
                        <Trash2 className="h-3 w-3" />
                        <span>{t("sessionsGov.delete")}</span>
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};
