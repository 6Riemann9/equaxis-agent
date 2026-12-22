import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ProjectConfigData } from "@shared/protocol";
import { getDesktopClient } from "../../../lib/client";
import { useT } from "../../../lib/i18n";
import { useDesktopStore } from "../../../store/useDesktopStore";
import {
  buildProjectModelOptions,
  configToDraft,
  decodeModelKey,
  isSameWorkspacePath,
  type ProjectDraft
} from "../project-config-helpers";

export function useProjectDetailController() {
  const t = useT();
  const activeCwd = useDesktopStore((s) => s.cwd);
  const bootstrap = useDesktopStore((s) => s.bootstrap);
  const registeredProjects = useDesktopStore((s) => s.registeredProjects);
  const selectedPath = useDesktopStore((s) => s.settingsSelectedProject);
  const setSelectedPath = useDesktopStore((s) => s.setSettingsSelectedProject);
  const refreshProjects = useDesktopStore((s) => s.refreshProjects);
  const refreshModels = useDesktopStore((s) => s.refreshModels);
  const syncProjectDefaultModel = useDesktopStore((s) => s.syncProjectDefaultModel);
  const syncProjectDefaultPermissionMode = useDesktopStore((s) => s.syncProjectDefaultPermissionMode);
  const addProject = useDesktopStore((s) => s.addProject);
  const updateProject = useDesktopStore((s) => s.updateProject);
  const removeProject = useDesktopStore((s) => s.removeProject);
  const pruneMissingProjects = useDesktopStore((s) => s.pruneMissingProjects);
  const switchWorkspace = useDesktopStore((s) => s.switchWorkspace);
  const setOpen = useDesktopStore((s) => s.setSettingsOpen);

  const selectedProject = useMemo(
    () =>
      registeredProjects.find((p) => isSameWorkspacePath(p.path, selectedPath)) ??
      registeredProjects[0] ??
      null,
    [registeredProjects, selectedPath]
  );

  const missingProjects = useMemo(
    () => registeredProjects.filter((p) => !p.exists),
    [registeredProjects]
  );
  const missingProjectsCount = missingProjects.length;

  const [config, setConfig] = useState<ProjectConfigData | null>(null);
  const [draft, setDraft] = useState<ProjectDraft | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [pruningMissing, setPruningMissing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);

  const [nameInput, setNameInput] = useState("");
  const [manualPathOpen, setManualPathOpen] = useState(false);
  const [manualPathInput, setManualPathInput] = useState("");
  const [addingProject, setAddingProject] = useState(false);
  const [debugOptionsOpen, setDebugOptionsOpen] = useState(false);
  const loadConfigSeqRef = useRef(0);

  const loadConfig = useCallback(async (projectPath: string) => {
    const seq = ++loadConfigSeqRef.current;
    setLoading(true);
    setError(null);
    setSaveNotice(null);
    try {
      const data = await getDesktopClient().projectConfigGet({ projectPath });
      if (loadConfigSeqRef.current !== seq) return;
      setConfig(data);
      setDraft(configToDraft(data));
    } catch (err) {
      if (loadConfigSeqRef.current !== seq) return;
      setConfig(null);
      setDraft(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (loadConfigSeqRef.current === seq) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    setNameInput(selectedProject?.name ?? "");
  }, [selectedProject?.path, selectedProject?.name]);

  useEffect(() => {
    if (selectedProject && !isSameWorkspacePath(selectedPath, selectedProject.path)) {
      setSelectedPath(selectedProject.path);
    }
  }, [selectedProject, selectedPath, setSelectedPath]);

  const configProjectPath = selectedProject?.path;
  useEffect(() => {
    if (!configProjectPath) {
      loadConfigSeqRef.current += 1;
      setLoading(false);
      setConfig(null);
      setDraft(null);
      return;
    }
    void loadConfig(configProjectPath);
    return () => {
      loadConfigSeqRef.current += 1;
    };
  }, [configProjectPath, loadConfig]);

  const isDirty = useMemo(() => {
    if (!config || !draft) return false;
    const base = configToDraft(config);
    return JSON.stringify(base) !== JSON.stringify(draft);
  }, [config, draft]);

  const handlePickOrOpenManual = async () => {
    setError(null);
    setAddingProject(true);
    try {
      await addProject();
      setManualPathOpen(false);
    } catch {
      setManualPathOpen(true);
    } finally {
      setAddingProject(false);
    }
  };

  const handleAddManualPath = async (e: React.FormEvent) => {
    e.preventDefault();
    const target = manualPathInput.trim();
    if (!target) return;
    setError(null);
    setAddingProject(true);
    try {
      const created = await addProject(target, undefined, { createIfMissing: true });
      if (created) {
        setSelectedPath(created.path);
      }
      setManualPathInput("");
      setManualPathOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setAddingProject(false);
    }
  };

  const handleSaveConfig = async () => {
    if (!selectedProject || !draft) return;
    const seq = loadConfigSeqRef.current;
    setSaving(true);
    setError(null);
    setSaveNotice(null);
    try {
      const { provider, model } = decodeModelKey(draft.modelKey);
      const updated = await getDesktopClient().projectConfigUpdate({
        projectPath: selectedProject.path,
        patch: {
          instructions: draft.instructions,
          defaultProvider: provider,
          defaultModel: model,
          defaultPermissionMode: draft.defaultPermissionMode,
          runtimeProfile: draft.runtimeProfile,
          reliabilityMode: draft.reliabilityMode,
          externalEditPolicy: draft.externalEditPolicy,
          externalEditRoots: draft.externalEditRoots,
          sandboxNetworkPolicy: draft.sandboxNetworkPolicy,
          sandboxNetworkAllowedHosts: draft.sandboxNetworkAllowedHosts,
          sandboxNetworkAllowTunFakeIp: draft.sandboxNetworkAllowTunFakeIp,
          worktreeEnabled: draft.worktreeEnabled,
          worktreeLocation: draft.worktreeLocation,
          env: draft.env
        }
      });
      if (loadConfigSeqRef.current !== seq) return;
      setConfig(updated);
      setDraft(configToDraft(updated));
      await refreshProjects();
      if (loadConfigSeqRef.current !== seq) return;
      if (isSameWorkspacePath(selectedProject.path, activeCwd)) {
        await refreshModels();
        if (loadConfigSeqRef.current !== seq) return;
        const nextEffectiveDefault =
          updated.defaultProvider && updated.defaultModel
            ? { provider: updated.defaultProvider, id: updated.defaultModel }
            : updated.effectiveDefaultProvider && updated.effectiveDefaultModel
              ? {
                  provider: updated.effectiveDefaultProvider,
                  id: updated.effectiveDefaultModel
                }
              : null;
        if (nextEffectiveDefault) {
          await syncProjectDefaultModel(nextEffectiveDefault, { applyToActive: true });
        } else {
          await syncProjectDefaultModel(null, { applyToActive: false });
        }
        if (loadConfigSeqRef.current !== seq) return;
        await syncProjectDefaultPermissionMode(updated.defaultPermissionMode || null, { applyToActive: true });
      }
      if (loadConfigSeqRef.current === seq) {
        setSaveNotice(t("projects.configSaved"));
      }
    } catch (err) {
      if (loadConfigSeqRef.current === seq) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (loadConfigSeqRef.current === seq) {
        setSaving(false);
      }
    }
  };

  const handleRenameProject = async () => {
    if (!selectedProject) return;
    const trimmed = nameInput.trim();
    if (!trimmed || trimmed === selectedProject.name) return;
    setError(null);
    try {
      await updateProject(selectedProject.path, { name: trimmed });
      setSaveNotice(t("projects.nameUpdated"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRemoveProject = async () => {
    if (!selectedProject || removing || pruningMissing) return;
    setRemoving(true);
    setError(null);
    setSaveNotice(null);
    try {
      await removeProject(selectedProject.path);
      setSaveNotice(t("projects.removedNotice", { name: selectedProject.name }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRemoving(false);
    }
  };

  const handlePruneMissingProjects = async () => {
    if (missingProjectsCount === 0 || removing || pruningMissing) return;
    const count = missingProjectsCount;
    setPruningMissing(true);
    setError(null);
    setSaveNotice(null);
    try {
      await pruneMissingProjects();
      setSaveNotice(t("projects.prunedMissingNotice", { count }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPruningMissing(false);
    }
  };

  const sandboxed = Boolean(bootstrap?.sandboxed);
  const modelOptions = useMemo(
    () => buildProjectModelOptions(config, draft?.modelKey, t.locale === "zh"),
    [config, draft?.modelKey, t.locale]
  );

  return {
    t,
    activeCwd,
    selectedProject,
    missingProjects,
    missingProjectsCount,
    config,
    draft,
    setDraft,
    loading,
    saving,
    removing,
    pruningMissing,
    error,
    saveNotice,
    nameInput,
    setNameInput,
    manualPathOpen,
    setManualPathOpen,
    manualPathInput,
    setManualPathInput,
    addingProject,
    debugOptionsOpen,
    setDebugOptionsOpen,
    isDirty,
    sandboxed,
    modelOptions,
    updateProject,
    switchWorkspace,
    setOpen,
    handlePickOrOpenManual,
    handleAddManualPath,
    handleSaveConfig,
    handleRenameProject,
    handleRemoveProject,
    handlePruneMissingProjects
  };
}
